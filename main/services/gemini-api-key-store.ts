import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface GeminiSecretCipher {
  isAvailable(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(encrypted: Buffer): string;
}

export interface StoredGeminiApiKey {
  apiKey: string;
  apiBase?: string;
}

const SECRET_FILE_NAME = 'gemini-api-key.bin';

interface SafeStorageLike {
  isEncryptionAvailable?: () => boolean;
  getSelectedStorageBackend?: () => string;
  encryptString?: (plain: string) => Buffer;
  decryptString?: (encrypted: Buffer) => string;
}

function loadElectronSafeStorage(): SafeStorageLike | null {
  try {
    // Lazy require keeps this module importable in pure-Node test suites where
    // the Electron host module is absent.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('electron') as { safeStorage?: SafeStorageLike } | undefined;
    return mod?.safeStorage ?? null;
  } catch {
    return null;
  }
}

export const electronGeminiSecretCipher: GeminiSecretCipher = {
  isAvailable(): boolean {
    try {
      const storage = loadElectronSafeStorage();
      if (!storage || typeof storage.isEncryptionAvailable !== 'function') return false;
      if (!storage.isEncryptionAvailable()) return false;
      if (process.platform === 'linux' && typeof storage.getSelectedStorageBackend === 'function') {
        return storage.getSelectedStorageBackend() !== 'basic_text';
      }
      return true;
    } catch {
      return false;
    }
  },
  encrypt(plain: string): Buffer {
    const storage = loadElectronSafeStorage();
    if (!storage || typeof storage.encryptString !== 'function') {
      throw new Error('OS secure storage encryption is unavailable');
    }
    return storage.encryptString(plain);
  },
  decrypt(encrypted: Buffer): string {
    const storage = loadElectronSafeStorage();
    if (!storage || typeof storage.decryptString !== 'function') {
      throw new Error('OS secure storage decryption is unavailable');
    }
    return storage.decryptString(encrypted);
  },
};

function secretFilePath(configRoot: string): string {
  return join(configRoot, SECRET_FILE_NAME);
}

/**
 * Encrypt and persist the Gemini API key using the OS credential store
 * (macOS Keychain / Windows DPAPI / Linux Secret Service via Electron safeStorage).
 *
 * Returns `true` when the key was encrypted and saved to `gemini-api-key.bin`,
 * or `false` when OS secure storage is unavailable on this host.
 */
export function writeEncryptedGeminiApiKey(
  configRoot: string,
  credential: StoredGeminiApiKey,
  cipher: GeminiSecretCipher = electronGeminiSecretCipher,
): boolean {
  const apiKey = credential.apiKey.trim();
  if (!apiKey) throw new Error('Gemini API key is required');
  if (!cipher.isAvailable()) return false;

  const payload = JSON.stringify({
    version: 1,
    apiKey,
    ...(credential.apiBase?.trim() ? { apiBase: credential.apiBase.trim() } : {}),
  });
  const encrypted = cipher.encrypt(payload);
  const target = secretFilePath(configRoot);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, encrypted, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { chmodSync(tmp, 0o600); } catch { /* best-effort */ }
  }
  try {
    renameSync(tmp, target);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore cleanup errors */ }
    throw error;
  }
  if (process.platform !== 'win32') {
    try { chmodSync(target, 0o600); } catch { /* best-effort */ }
  }
  return true;
}

/**
 * Read and decrypt the persisted Gemini API key, returning `null` when absent,
 * unreadable, or OS secure storage is unavailable.
 */
export function readEncryptedGeminiApiKey(
  configRoot: string,
  cipher: GeminiSecretCipher = electronGeminiSecretCipher,
): StoredGeminiApiKey | null {
  const target = secretFilePath(configRoot);
  if (!existsSync(target) || !cipher.isAvailable()) return null;
  try {
    const raw = readFileSync(target);
    if (!raw.length) return null;
    const decrypted = cipher.decrypt(raw);
    const parsed = JSON.parse(decrypted) as { apiKey?: unknown; apiBase?: unknown };
    const apiKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
    if (!apiKey) return null;
    const apiBase = typeof parsed.apiBase === 'string' && parsed.apiBase.trim()
      ? parsed.apiBase.trim()
      : undefined;
    return apiBase ? { apiKey, apiBase } : { apiKey };
  } catch {
    return null;
  }
}

export function hasEncryptedGeminiApiKey(configRoot: string): boolean {
  return existsSync(secretFilePath(configRoot));
}

const FALLBACK_CONFIG_FILE_NAME = 'gemini-api-key.json';

/**
 * Read the persisted Gemini API key from OS secure storage first, falling back
 * to the engine's `0o600` config file (`gemini-api-key.json`) only when no
 * OS-encrypted secret file exists on this host.
 */
export function readStoredGeminiApiKey(
  configRoot: string,
  cipher: GeminiSecretCipher = electronGeminiSecretCipher,
): StoredGeminiApiKey | null {
  const encrypted = readEncryptedGeminiApiKey(configRoot, cipher);
  if (encrypted) return encrypted;
  // When an encrypted secret file exists, never fall back to plaintext files.
  if (hasEncryptedGeminiApiKey(configRoot)) return null;
  const fallbackPath = join(configRoot, FALLBACK_CONFIG_FILE_NAME);
  if (!existsSync(fallbackPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(fallbackPath, 'utf8')) as { apiKey?: unknown; apiBase?: unknown };
    const apiKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
    if (!apiKey) return null;
    const apiBase = typeof parsed.apiBase === 'string' && parsed.apiBase.trim()
      ? parsed.apiBase.trim()
      : undefined;
    return apiBase ? { apiKey, apiBase } : { apiKey };
  } catch {
    return null;
  }
}

export function clearEncryptedGeminiApiKey(configRoot: string): void {
  try {
    rmSync(secretFilePath(configRoot), { force: true });
  } catch {
    // Missing file or transient removal error should not block sign-out.
  }
}
