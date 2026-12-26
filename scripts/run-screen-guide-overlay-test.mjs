import { assertElectronGuiAvailable, spawnElectronGuiSync } from './electron-test-preflight.cjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

assertElectronGuiAvailable();
const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'klaus-screen-guide-overlay-'));
const tempHome = join(scratch, 'home');
const userDataDir = join(scratch, 'user-data');
mkdirSync(tempHome, { recursive: true });
mkdirSync(userDataDir, { recursive: true });
const resultFile = process.env.KLAUS_SCREEN_GUIDE_RESULT
  ? resolve(process.env.KLAUS_SCREEN_GUIDE_RESULT)
  : join(scratch, 'result.json');

const env = {
  ...process.env,
  ...(process.platform === 'win32' ? {} : { HOME: tempHome }),
  KLAUS_CONFIG_DIR: join(tempHome, '.klaus'),
  KLAUS_SCREEN_GUIDE_USERDATA: userDataDir,
  KLAUS_SCREEN_GUIDE_RESULT: resultFile,
};
delete env.ELECTRON_RUN_AS_NODE;

try {
  const result = spawnElectronGuiSync(
    require('electron'),
    ['tests/screen-guide-overlay-electron.cjs'],
    { cwd: desktop, env, stdio: 'inherit', timeout: 60_000 },
  );
  if (result.error) throw result.error;
  let summary;
  try {
    summary = JSON.parse(readFileSync(resultFile, 'utf8'));
  } catch (readError) {
    throw new Error(
      `Screen guide overlay harness exited with status=${result.status} signal=${result.signal} without writing ${resultFile}: ${readError instanceof Error ? readError.message : String(readError)}`,
    );
  }
  if (result.status !== 0 || summary.failed !== 0 || summary.passed < 6) {
    throw new Error(`Screen guide overlay harness failed (status=${result.status}): ${JSON.stringify(summary)}`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
