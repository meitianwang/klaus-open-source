import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  writeSync,
} from 'node:fs';

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/**
 * Create a local storage directory with owner-only permissions (`0o700`) on POSIX
 * platforms. Existing directories keep their pre-existing permission bits
 * untouched (aligned with create-only session storage hardening) while still
 * rejecting symlinks and non-directory paths.
 */
export function ensurePrivateDirectory(directory: string): void {
  if (process.platform === 'win32') {
    mkdirSync(directory, { recursive: true });
    return;
  }
  let existed = false;
  try {
    const existing = lstatSync(directory);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error('Private storage root must be a real directory');
    }
    existed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  if (existed) return;
  mkdirSync(directory, { recursive: true, mode: PRIVATE_DIR_MODE });
  const created = lstatSync(directory);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error('Private storage root must be a real directory');
  }
  if ((created.mode & 0o077) !== 0) {
    chmodSync(directory, PRIVATE_DIR_MODE);
  }
}

/**
 * Tighten a newly created private file to `0o600` on POSIX platforms and refuse
 * symbolic links so local logs and ledgers cannot be redirected.
 */
export function ensurePrivateFileMode(filePath: string): void {
  if (process.platform === 'win32') return;
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error('Private storage file must be a regular file');
  }
  if ((stats.mode & 0o077) !== 0) {
    chmodSync(filePath, PRIVATE_FILE_MODE);
  }
}

/**
 * Append one UTF-8 line to a bounded local JSONL file. Newly created files
 * receive owner-only (`0o600`) permissions on POSIX platforms with `O_NOFOLLOW`,
 * while pre-existing legacy files keep their existing mode and contents intact.
 */
export function appendPrivateJsonLine(
  directory: string,
  filePath: string,
  line: string,
  maxBytes: number,
): void {
  ensurePrivateDirectory(directory);
  let size = 0;
  let existed = false;
  try {
    const existing = process.platform === 'win32' ? statSync(filePath) : lstatSync(filePath);
    if (process.platform !== 'win32' && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new Error('Private ledger file must be a regular file');
    }
    size = existing.size;
    existed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }

  let rotated = false;
  if (size >= maxBytes) {
    const previousPath = `${filePath}.previous`;
    try {
      renameSync(filePath, previousPath);
      rotated = true;
    } catch {
      // Rotation is best-effort; continue appending so events are not silently lost.
    }
  }

  if (process.platform === 'win32') {
    appendFileSync(filePath, line, 'utf8');
    return;
  }

  const createdNew = !existed || rotated;
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | noFollow;
  const fd = openSync(filePath, flags, PRIVATE_FILE_MODE);
  try {
    writeSync(fd, line, undefined, 'utf8');
  } finally {
    closeSync(fd);
  }
  if (createdNew) {
    ensurePrivateFileMode(filePath);
  }
}
