import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WindowsCredentialStore, type WindowsSafeStorage } from '../main/native/windows-credentials';

function createMockSafeStorage(options?: { available?: boolean }): WindowsSafeStorage {
  const available = options?.available ?? true;
  const prefix = Buffer.from('mock-oscrypt-v1:');
  return {
    async isAsyncEncryptionAvailable() { return available; },
    async encryptStringAsync(value: string) {
      const payload = Buffer.from(value, 'utf8');
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ 0x5a;
      return Buffer.concat([prefix, masked]);
    },
    async decryptStringAsync(bytes: Buffer) {
      if (!bytes.subarray(0, prefix.length).equals(prefix)) throw new Error('bad ciphertext');
      const masked = bytes.subarray(prefix.length);
      const plain = Buffer.alloc(masked.length);
      for (let i = 0; i < masked.length; i++) plain[i] = masked[i]! ^ 0x5a;
      return { result: plain.toString('utf8'), shouldReEncrypt: false };
    },
  };
}

function makeTempRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'klaus-win-cred-'));
}

function account(id: string, accessToken: string) {
  return {
    id,
    email: `${id}@example.com`,
    tokens: {
      accessToken,
      refreshToken: `refresh-${id}`,
      expiresAt: Date.now() + 3600_000,
    },
  };
}

test('writeClaudeAccounts writes encrypted store and engine-readable copy with ACL hook', async () => {
  const root = makeTempRoot();
  const restricted: string[] = [];
  const store = new WindowsCredentialStore(
    'res-1',
    root,
    createMockSafeStorage(),
    5000,
    undefined,
    undefined,
    undefined,
    undefined,
    async filePath => { restricted.push(filePath); },
  );
  try {
    // Seed an unrelated key in the copy and a legacy plaintext file to verify preservation + cleanup.
    const copyPath = path.join(root, 'claude-subscription-oauth.json');
    const legacyPath = path.join(root, '.credentials.json');
    writeFileSync(copyPath, JSON.stringify({ customMeta: 'keep', claudeAiOauth: { accessToken: 'old' } }));
    writeFileSync(legacyPath, JSON.stringify({ claudeAiOauth: { accessToken: 'legacy-plain' } }));

    const accounts = [account('a1', 'tok-a1')];
    const result = await store.writeClaudeAccounts(accounts);
    assert.deepEqual(result, { success: true });

    assert.equal(existsSync(path.join(root, '.credentials.enc')), true);
    assert.equal(existsSync(legacyPath), false);
    assert.equal(existsSync(copyPath), true);
    assert.deepEqual(restricted, [copyPath]);

    const copyJson = JSON.parse(readFileSync(copyPath, 'utf8'));
    assert.equal(copyJson.customMeta, 'keep');
    assert.equal(copyJson.claudeAiOauth, undefined);
    assert.equal(copyJson.accounts.length, 1);
    assert.equal(copyJson.accounts[0].tokens.accessToken, 'tok-a1');

    // Re-login replaces both encrypted store and engine copy.
    const relogin = await store.writeClaudeAccounts([account('a1', 'tok-a1-renewed')]);
    assert.deepEqual(relogin, { success: true });
    assert.equal(JSON.parse(readFileSync(copyPath, 'utf8')).accounts[0].tokens.accessToken, 'tok-a1-renewed');
    const readBack = await store.readClaudeAccounts();
    assert.equal(readBack.accounts[0] && (readBack.accounts[0] as any).tokens.accessToken, 'tok-a1-renewed');
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('syncClaudeEngineCopy self-heals upgraded Windows profiles that only have .credentials.enc', async () => {
  const root = makeTempRoot();
  const storage = createMockSafeStorage();
  const restricted: string[] = [];
  const store = new WindowsCredentialStore(
    'res-upgrade',
    root,
    storage,
    5000,
    undefined,
    undefined,
    undefined,
    undefined,
    async filePath => { restricted.push(filePath); },
  );
  try {
    // Simulate a profile from an earlier Windows build: only .credentials.enc exists.
    const encryptedBytes = await storage.encryptStringAsync(JSON.stringify({ accounts: [account('u1', 'tok-upgraded')] }));
    writeFileSync(path.join(root, '.credentials.enc'), encryptedBytes);
    const copyPath = path.join(root, 'claude-subscription-oauth.json');
    assert.equal(existsSync(copyPath), false);

    const first = await store.syncClaudeEngineCopy();
    assert.deepEqual(first, { synced: true });
    assert.equal(existsSync(copyPath), true);
    assert.deepEqual(restricted, [copyPath]);
    const copyJson = JSON.parse(readFileSync(copyPath, 'utf8'));
    assert.equal(copyJson.accounts[0].tokens.accessToken, 'tok-upgraded');

    // Second call is a no-op once the engine copy exists.
    const second = await store.syncClaudeEngineCopy();
    assert.deepEqual(second, { synced: false });
    assert.equal(restricted.length, 1);
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('syncClaudeEngineCopy self-heals legacy claudeAiOauth shape in .credentials.enc', async () => {
  const root = makeTempRoot();
  const storage = createMockSafeStorage();
  const store = new WindowsCredentialStore('res-legacy', root, storage, 5000);
  try {
    const encryptedBytes = await storage.encryptStringAsync(JSON.stringify({
      claudeAiOauth: { accessToken: 'tok-legacy', refreshToken: 'ref-legacy' },
    }));
    writeFileSync(path.join(root, '.credentials.enc'), encryptedBytes);

    const result = await store.syncClaudeEngineCopy();
    assert.deepEqual(result, { synced: true });
    const copyJson = JSON.parse(readFileSync(path.join(root, 'claude-subscription-oauth.json'), 'utf8'));
    assert.equal(copyJson.claudeAiOauth.accessToken, 'tok-legacy');
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('readClaudeAccounts respects engine-rotated account order and CLI logins after desktop logout', async () => {
  const root = makeTempRoot();
  const storage = createMockSafeStorage();
  const store = new WindowsCredentialStore('res-rotate', root, storage, 5000);
  try {
    const a = account('acct-a', 'tok-a');
    const b = account('acct-b', 'tok-b');
    assert.deepEqual(await store.writeClaudeAccounts([a, b]), { success: true });

    // Simulate engine rotation reordering claude-subscription-oauth.json to [b, a].
    const copyPath = path.join(root, 'claude-subscription-oauth.json');
    writeFileSync(copyPath, JSON.stringify({ accounts: [b, a] }));

    // syncClaudeEngineCopy must not clobber engine rotation.
    assert.deepEqual(await store.syncClaudeEngineCopy(), { synced: false });
    assert.deepEqual(JSON.parse(readFileSync(copyPath, 'utf8')).accounts.map((x: any) => x.id), ['acct-b', 'acct-a']);

    // Desktop read adopts the rotated head order.
    const rotated = await store.readClaudeAccounts();
    assert.deepEqual(rotated.accounts.map((x: any) => x.id), ['acct-b', 'acct-a']);

    // Logout removes the engine copy and writes an encrypted tombstone.
    assert.equal(await store.removeClaudeOAuth(), true);
    assert.equal(existsSync(copyPath), false);
    assert.deepEqual((await store.readClaudeAccounts()).accounts, []);

    // A later CLI login writing claude-subscription-oauth.json is visible despite the {} tombstone.
    writeFileSync(copyPath, JSON.stringify({ claudeAiOauth: { accessToken: 'tok-cli', refreshToken: 'ref-cli' } }));
    const fromCli = await store.readClaudeAccounts();
    assert.equal(fromCli.accounts.length, 1);
    assert.equal((fromCli.accounts[0] as any).tokens.accessToken, 'tok-cli');
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('encryption unavailable refuses to write either .credentials.enc or engine copy', async () => {
  const root = makeTempRoot();
  const store = new WindowsCredentialStore('res-noenc', root, createMockSafeStorage({ available: false }), 5000);
  try {
    const res1 = await store.writeClaudeAccounts([account('a1', 'tok-secret')]);
    assert.deepEqual(res1, { success: false, error: 'windows_credential_encryption_unavailable' });
    const res2 = await store.writeClaudeOAuth({ accessToken: 'tok-secret' });
    assert.deepEqual(res2, { success: false, error: 'windows_credential_encryption_unavailable' });
    assert.equal(existsSync(path.join(root, '.credentials.enc')), false);
    assert.equal(existsSync(path.join(root, 'claude-subscription-oauth.json')), false);
  } finally {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('syncClaudeEngineCopy returns key error cleanly and removeClaudeOAuth cleans copy under legacyProof', async () => {
  const root = makeTempRoot();
  const storage = createMockSafeStorage();
  try {
    const encryptedBytes = await storage.encryptStringAsync(JSON.stringify({ claudeAiOauth: { accessToken: 'old' } }));
    const plaintextBytes = Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: 'legacy-tok' } }));
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, '.credentials.enc'), encryptedBytes);
    writeFileSync(path.join(root, '.credentials.json'), plaintextBytes);
    writeFileSync(path.join(root, 'claude-subscription-oauth.json'), JSON.stringify({ accounts: [account('stale', 'tok-stale')] }));

    const blockedStore = new WindowsCredentialStore('res-keyerr', root, storage, 5000, 'windows_credentials_key_conflict');
    try {
      const blocked = await blockedStore.syncClaudeEngineCopy();
      assert.deepEqual(blocked, { synced: false, error: 'windows_credentials_key_conflict' });
    } finally {
      await blockedStore.close();
    }

    const proofStore = new WindowsCredentialStore(
      'res-proof',
      root,
      storage,
      5000,
      undefined,
      {
        encryptedSha256: createHash('sha256').update(encryptedBytes).digest('hex'),
        plaintextSha256: createHash('sha256').update(plaintextBytes).digest('hex'),
      },
      {
        async prepare() {},
        async commit() {},
      },
    );
    try {
      assert.equal(await proofStore.removeClaudeOAuth(), true);
      assert.equal(existsSync(path.join(root, 'claude-subscription-oauth.json')), false);
      assert.equal(existsSync(path.join(root, '.credentials.json')), false);
    } finally {
      await proofStore.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
