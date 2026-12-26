import { assertElectronGuiAvailable, spawnElectronGuiSync } from './electron-test-preflight.cjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

assertElectronGuiAvailable();
const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'klaus-cu-phase2-gui-'));
const tempHome = join(scratch, 'home');
const userDataDir = join(scratch, 'user-data');
mkdirSync(tempHome, { recursive: true });
mkdirSync(userDataDir, { recursive: true });
const resultFile = process.env.KLAUS_PHASE2_GUI_RESULT
  ? resolve(process.env.KLAUS_PHASE2_GUI_RESULT)
  : join(scratch, 'result.json');

const env = {
  ...process.env,
  ...(process.platform === 'win32' ? {} : { HOME: tempHome }),
  KLAUS_CONFIG_DIR: join(tempHome, '.klaus'),
  KLAUS_PHASE2_GUI_USERDATA: userDataDir,
  KLAUS_PHASE2_GUI_RESULT: resultFile,
};
delete env.ELECTRON_RUN_AS_NODE;

try {
  const result = spawnElectronGuiSync(
    require('electron'),
    ['tests/computer-use-phase2-gui-electron.cjs'],
    { cwd: desktop, env, stdio: 'inherit', timeout: 60_000 },
  );
  if (result.error) throw result.error;
  let summary;
  try {
    summary = JSON.parse(readFileSync(resultFile, 'utf8'));
  } catch (readError) {
    throw new Error(
      `Phase 2 GUI harness exited with status=${result.status} signal=${result.signal} without writing ${resultFile}: ${readError instanceof Error ? readError.message : String(readError)}`,
    );
  }
  if (result.status !== 0 || summary.failed !== 0 || summary.passed < 2) {
    throw new Error(`Phase 2 GUI harness failed (status=${result.status}): ${JSON.stringify(summary)}`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
