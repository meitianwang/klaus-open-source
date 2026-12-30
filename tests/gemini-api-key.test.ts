import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '../main/ipc/contract';
import {
  clearEncryptedGeminiApiKey,
  hasEncryptedGeminiApiKey,
  readEncryptedGeminiApiKey,
  readStoredGeminiApiKey,
  writeEncryptedGeminiApiKey,
  type GeminiSecretCipher,
} from '../main/services/gemini-api-key-store';
import { SubscriptionAuthService } from '../main/services/subscription-auth';
import { Harness } from './harness';

function makeMockCipher(available = true): GeminiSecretCipher {
  const prefix = Buffer.from('ENC-V1:');
  return {
    isAvailable: () => available,
    encrypt: (plain: string) => Buffer.concat([prefix, Buffer.from(plain, 'utf8').reverse()]),
    decrypt: (encrypted: Buffer) => {
      assert.equal(encrypted.subarray(0, prefix.length).toString('utf8'), 'ENC-V1:');
      return Buffer.from(encrypted.subarray(prefix.length)).reverse().toString('utf8');
    },
  };
}

export async function run(): Promise<void> {
  const h = new Harness();

  await h.test('encrypted store round-trips key + custom baseUrl without writing plaintext', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-gemini-store-'));
    try {
      const cipher = makeMockCipher(true);
      const secret = 'AIzaSyTestRoundTripSecret9999';
      const written = writeEncryptedGeminiApiKey(dir, {
        apiKey: secret,
        apiBase: 'https://proxy.example.com/gemini',
      }, cipher);
      assert.equal(written, true);
      assert.equal(hasEncryptedGeminiApiKey(dir), true);

      const raw = readFileSync(join(dir, 'gemini-api-key.bin')).toString('utf8');
      assert.equal(raw.includes(secret), false, 'ciphertext must not contain raw API key');

      const restored = readEncryptedGeminiApiKey(dir, cipher);
      assert.deepEqual(restored, {
        apiKey: secret,
        apiBase: 'https://proxy.example.com/gemini',
      });

      clearEncryptedGeminiApiKey(dir);
      assert.equal(hasEncryptedGeminiApiKey(dir), false);
      assert.equal(readEncryptedGeminiApiKey(dir, cipher), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await h.test('encrypted store returns false when OS secure storage is unavailable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-gemini-store-unavail-'));
    try {
      const cipher = makeMockCipher(false);
      assert.equal(writeEncryptedGeminiApiKey(dir, { apiKey: 'AIzaSyFallback' }, cipher), false);
      assert.equal(hasEncryptedGeminiApiKey(dir), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await h.test('SubscriptionAuthService encrypts locally, sends persistSecret=false, hydrates on restart, and wipes on logout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-gemini-subauth-'));
    try {
      const cipher = makeMockCipher(true);
      const calls: Array<{ method: string; params: Json }> = [];
      const authChanges: Array<{ signedOut?: boolean; source?: string } | undefined> = [];
      let engineLoggedIn = false;

      const service = new SubscriptionAuthService({
        configRoot: dir,
        geminiSecretCipher: cipher,
        openExternal: async () => {},
        onAuthChanged: change => { authChanges.push(change); },
        request: async (method, params) => {
          calls.push({ method, params: params ?? {} });
          if (method === 'gemini/setApiKey') {
            engineLoggedIn = true;
            return {
              ok: true,
              loggedIn: true,
              account: 'AIza...8901',
              apiBase: 'https://generativelanguage.googleapis.com',
              storage: 'secure',
            };
          }
          if (method === 'gemini/status') {
            return {
              loggedIn: engineLoggedIn,
              account: engineLoggedIn ? 'AIza...8901' : null,
              apiBase: 'https://generativelanguage.googleapis.com',
            };
          }
          if (method === 'gemini/logout') {
            engineLoggedIn = false;
            return { ok: true, loggedIn: false };
          }
          if (method === 'gemini/models') {
            return {
              models: [{ key: 'gemini-2.5-pro', display_name: 'Gemini 2.5 Pro' }],
            };
          }
          throw new Error(`unexpected method: ${method}`);
        },
      });

      const saved = await service.geminiSetApiKey('AIzaSyDesktopKey12345678901') as Record<string, unknown>;
      assert.equal(saved.ok, true);
      assert.equal(saved.storage, 'secure');
      assert.equal(saved.secureStorageAvailable, true);
      assert.equal(existsSync(join(dir, 'gemini-api-key.bin')), true);
      assert.equal(calls[0]?.method, 'gemini/setApiKey');
      assert.deepEqual(calls[0]?.params, {
        apiKey: 'AIzaSyDesktopKey12345678901',
        persistSecret: false,
      });
      assert.deepEqual(authChanges[0], { source: 'gemini' });

      // Simulate an engine restart where in-memory secret is cleared while
      // `gemini-api-key.bin` remains on disk.
      engineLoggedIn = false;
      const statusAfterRestart = await service.geminiStatus() as Record<string, unknown>;
      assert.equal(statusAfterRestart.loggedIn, true);
      const hydrateCall = calls.find(
        c => c.method === 'gemini/setApiKey' && (c.params as Record<string, unknown>).hydrate === true,
      );
      assert.ok(hydrateCall, 'geminiStatus should auto-hydrate encrypted key into engine memory');
      assert.equal((hydrateCall?.params as Record<string, unknown>).persistSecret, false);

      const models = await service.geminiModels() as { ok: boolean; models: Array<{ id: string }> };
      assert.equal(models.ok, true);
      assert.equal(models.models[0]?.id, 'gemini-2.5-pro');

      const out = await service.geminiLogout() as Record<string, unknown>;
      assert.equal(out.ok, true);
      assert.equal(hasEncryptedGeminiApiKey(dir), false);
      assert.deepEqual(authChanges[authChanges.length - 1], { signedOut: true, source: 'gemini' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await h.test('geminiStatus does not probe OS secure storage when no encrypted key exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-gemini-no-keychain-'));
    try {
      let availabilityChecks = 0;
      const service = new SubscriptionAuthService({
        configRoot: dir,
        geminiSecretCipher: {
          isAvailable: () => {
            availabilityChecks += 1;
            return true;
          },
          encrypt: () => Buffer.alloc(0),
          decrypt: () => '',
        },
        openExternal: async () => {},
        onAuthChanged: () => {},
        request: async () => ({ loggedIn: false }),
      });

      const status = await service.geminiStatus() as Record<string, unknown>;
      assert.equal(status.loggedIn, false);
      assert.equal(availabilityChecks, 0, 'startup status must not touch macOS Keychain when no key is stored');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await h.test('SubscriptionAuthService falls back to persistSecret=true when OS secure storage is unavailable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-gemini-subauth-file-'));
    try {
      const cipher = makeMockCipher(false);
      const calls: Array<{ method: string; params: Json }> = [];
      const service = new SubscriptionAuthService({
        configRoot: dir,
        geminiSecretCipher: cipher,
        openExternal: async () => {},
        onAuthChanged: () => {},
        request: async (method, params) => {
          calls.push({ method, params: params ?? {} });
          return { ok: true, loggedIn: true, storage: 'file' };
        },
      });

      const saved = await service.geminiSetApiKey('AIzaSyFallbackKey123456', 'https://proxy.example.com/v1beta') as Record<string, unknown>;
      assert.equal(saved.storage, 'file');
      assert.equal(saved.secureStorageAvailable, false);
      assert.equal(hasEncryptedGeminiApiKey(dir), false);
      assert.deepEqual(calls[0]?.params, {
        apiKey: 'AIzaSyFallbackKey123456',
        baseUrl: 'https://proxy.example.com/v1beta',
        persistSecret: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await h.test('readStoredGeminiApiKey prefers encrypted store, blocks plaintext fallback when .bin exists, and falls back to gemini-api-key.json when no .bin exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-gemini-stored-fallback-'));
    try {
      const cipher = makeMockCipher(true);
      const unavailableCipher = makeMockCipher(false);

      // 1. Plaintext engine fallback file when OS secure storage was not used.
      writeFileSync(
        join(dir, 'gemini-api-key.json'),
        JSON.stringify({ apiKey: 'AIzaSyFileFallbackKey999', apiBase: 'https://generativelanguage.googleapis.com' }),
      );
      assert.deepEqual(readStoredGeminiApiKey(dir, unavailableCipher), {
        apiKey: 'AIzaSyFileFallbackKey999',
        apiBase: 'https://generativelanguage.googleapis.com',
      });

      // 2. Encrypted store takes precedence once written.
      writeEncryptedGeminiApiKey(dir, { apiKey: 'AIzaSyEncryptedPrimaryKey888' }, cipher);
      assert.deepEqual(readStoredGeminiApiKey(dir, cipher), {
        apiKey: 'AIzaSyEncryptedPrimaryKey888',
      });

      // 3. When .bin exists but OS secure storage is unavailable, do NOT fall back to plaintext.
      assert.equal(readStoredGeminiApiKey(dir, unavailableCipher), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  process.exitCode = await h.finish(join(__dirname, 'gemini-api-key-result.json'), 'gemini-api-key');
}

if (require.main === module) {
  run().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
