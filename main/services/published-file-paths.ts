import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { FILE_CITE_PREFIX, parseFileCitation, parseFileCiteDirectives } from '../../contracts/file-citation';
import { pathInside } from './workspaces';
import { isSpecialWindowsPath } from './windows-file-target';

interface MarkdownNode {
  type: string;
  url?: string;
  value?: string;
  children?: MarkdownNode[];
}

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
]);

const SENSITIVE_SUBPATHS = [
  '/.config/gcloud/',
  '/.config/gh/',
  '/library/keychains/',
];

const SENSITIVE_SYSTEM_PATHS = new Set([
  '/etc/shadow',
  '/etc/sudoers',
  '/etc/master.passwd',
  '/private/etc/shadow',
  '/private/etc/sudoers',
  '/private/etc/master.passwd',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.sqlite',
  '.sqlite3',
  '.sqlite-wal',
  '.sqlite-shm',
  '.db',
  '.db-wal',
  '.db-shm',
  '.kdbx',
  '.keychain',
  '.keychain-db',
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.ppk',
  '.secret',
  '.secrets',
]);

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'authorized_keys',
  'known_hosts',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secret.json',
  'token.json',
  'tokens.json',
  'auth.json',
  'oauth.json',
  'master.key',
  'cookies.sqlite',
  'login data',
  'key4.db',
  'logins.json',
  '.standing-approvals.json',
  '.coordinator-guard.cjs',
  '.worker-standing-rules-guard.cjs',
]);

function isSensitiveSinglePath(candidate: string): boolean {
  const normalized = resolve(candidate).replace(/\\/gu, '/').toLowerCase();
  if (SENSITIVE_SYSTEM_PATHS.has(normalized)) return true;
  for (const subpath of SENSITIVE_SUBPATHS) {
    if (normalized.includes(subpath)) return true;
  }
  const segments = normalized.split('/').filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    if (SENSITIVE_DIR_SEGMENTS.has(segments[i]!)) return true;
  }
  const base = basename(normalized);
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (
    base.startsWith('.env.')
    || base.startsWith('id_rsa.')
    || base.startsWith('id_ed25519.')
    || base.startsWith('id_ecdsa.')
    || base.startsWith('id_dsa.')
  ) {
    return true;
  }
  const ext = extname(base);
  if (ext && SENSITIVE_EXTENSIONS.has(ext)) return true;
  return false;
}

/**
 * Whether a file path (checked on both reported and canonical realpath spellings)
 * points at a credential, key, database, or private host configuration file that
 * must never be admitted through cross-session or assistant-cited preview fallback.
 *
 * When `configRoot` is supplied, every path inside `configRoot` (and its canonical
 * realpath) is also blocked so cited-link fallback can never reach local databases,
 * auth stores, session transcripts, or another Bot's private home directory.
 */
export function isSensitivePreviewPath(rawPath: string, realPath: string, configRoot?: string): boolean {
  const reported = resolve(rawPath);
  const canonical = resolve(realPath);
  if (isSensitiveSinglePath(reported) || isSensitiveSinglePath(canonical)) return true;
  if (configRoot) {
    const resolvedConfig = resolve(configRoot);
    let canonicalConfig = resolvedConfig;
    try { canonicalConfig = resolve(realpathSync(resolvedConfig)); } catch { /* Config dir may not exist yet. */ }
    if (
      pathInside(reported, resolvedConfig)
      || pathInside(reported, canonicalConfig)
      || pathInside(canonical, resolvedConfig)
      || pathInside(canonical, canonicalConfig)
    ) {
      return true;
    }
  }
  return false;
}

/** Expand a leading `~`, `~/…`, or `~\…` against the host home directory. */
export function expandTildePath(rawPath: string, homeDir?: string): string {
  const value = String(rawPath || '').trim();
  const base = homeDir || homedir();
  if (!base) return value;
  if (value === '~') return base;
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(base, value.slice(2));
  return value;
}

/** Normalize a markdown link or file-cite path into an absolute local path. */
export function normalizePreviewFileHref(
  rawHref: string,
  options?: { cwd?: string; homeDir?: string },
): string | null {
  let href = String(rawHref || '').trim();
  if (!href) return null;
  if (/^sandbox:/iu.test(href)) href = href.slice(8);
  const home = options?.homeDir || homedir();
  let candidate: string | null = null;
  const citation = parseFileCitation(href, options?.cwd, home);
  if (citation) {
    candidate = citation.path;
  } else if (/^file:/iu.test(href)) {
    try { candidate = fileURLToPath(href); } catch { return null; }
  }
  if (!candidate) return null;
  candidate = expandTildePath(candidate, home);
  if (!isAbsolute(candidate) || /[\u0000-\u001f\u007f]/u.test(candidate)) return null;
  if (process.platform === 'win32' && isSpecialWindowsPath(candidate)) return null;
  return resolve(candidate);
}

/** Collect explicit file link targets and file-citation directives from prose only. */
function fileLinkTargets(text: string): string[] {
  let root: MarkdownNode;
  try {
    root = fromMarkdown(text, {
      extensions: [gfm({ singleTilde: false })],
      mdastExtensions: [gfmFromMarkdown()],
    }) as MarkdownNode;
  } catch {
    return [];
  }
  const targets: string[] = [];
  const walk = (node: MarkdownNode): void => {
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html') return;
    if (node.type === 'link' && typeof node.url === 'string') {
      targets.push(node.url);
    }
    if (node.type === 'text' && typeof node.value === 'string' && node.value.includes(FILE_CITE_PREFIX)) {
      for (const directive of parseFileCiteDirectives(node.value)) {
        if (directive.path) targets.push(directive.path);
      }
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return targets;
}

export interface PublishedFileGrant {
  reported: string;
  canonical: string;
}

/**
 * Extract read-only file preview grants explicitly linked or cited by an
 * assistant-authored reply.
 *
 * Only Markdown links and file-citation directives outside code blocks and
 * inline code qualify, and every target must currently exist as a regular file
 * and pass the sensitive-path blocklist on both its reported and canonical paths.
 */
export function publishedFilePaths(
  text: string,
  options?: { configRoot?: string; cwd?: string; homeDir?: string },
): PublishedFileGrant[] {
  if (typeof text !== 'string' || (!text.includes('](') && !text.includes(FILE_CITE_PREFIX))) return [];
  const seen = new Set<string>();
  const grants: PublishedFileGrant[] = [];
  for (const rawTarget of fileLinkTargets(text)) {
    const reported = normalizePreviewFileHref(rawTarget, options);
    if (!reported) continue;
    try {
      const canonical = resolve(realpathSync(reported));
      if (!statSync(canonical).isFile()) continue;
      if (isSensitivePreviewPath(reported, canonical, options?.configRoot)) continue;
      const key = `${reported}\0${canonical}`;
      if (seen.has(key)) continue;
      seen.add(key);
      grants.push({ reported, canonical });
    } catch {
      // Missing files, directories, and broken symlinks grant no preview capability.
    }
  }
  return grants;
}
