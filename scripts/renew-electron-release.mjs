#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { renewReleaseMetadata, renewRemoteRelease } from '../packaging/release-renew.mjs';
import { SshReleaseStore } from '../packaging/release-publish.mjs';
import { DEFAULT_DESKTOP_EDITION, useDesktopEditionsFile } from '../packaging/desktop-edition.mjs';

// `~/.tauri` is the load-bearing key location, not a leftover — see the note in
// release-desktop.mjs. Override with `KLAUS_UPDATE_KEY_FILE`.

const { values } = parseArgs({
  options: {
    edition: { type: 'string', default: DEFAULT_DESKTOP_EDITION },
    'editions-file': { type: 'string' },
    directory: { type: 'string' },
    out: { type: 'string' },
    origin: { type: 'string' },
    'artifact-origin': { type: 'string' },
    'lifetime-days': { type: 'string', default: '30' },
    remote: { type: 'boolean' },
    'ssh-host': { type: 'string' },
    'remote-dir': { type: 'string' },
    'legacy-bridge': { type: 'boolean' },
    'if-present': { type: 'boolean' },
    'skip-restart': { type: 'boolean' },
    'skip-verify-http': { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
if (values.help) {
  console.log('node scripts/renew-electron-release.mjs (--directory <existing signed release set> --out <fresh directory> | --remote --ssh-host <SSH target> [--remote-dir <path>] [--out <fresh directory>] [--legacy-bridge] [--if-present] [--skip-restart]) [--origin <HTTPS origin>] [--edition <id> (default domestic; additional editions come from --editions-file / KLAUS_DESKTOP_EDITIONS_FILE)] [--lifetime-days 1..31]\nRenews signed update metadata without changing artifacts, signatures or receipts. Local mode writes a fresh directory without publishing; --remote renews signed envelopes in place on the remote store without downloading installer binaries.');
} else {
  try {
    useDesktopEditionsFile(values['editions-file']);
    const password = process.env.KLAUS_UPDATE_KEY_PASSWORD ?? '';
    delete process.env.KLAUS_UPDATE_KEY_PASSWORD;
    const signing = {
      executable: process.env.KLAUS_MINISIGN ?? 'minisign',
      privateKeyFile: process.env.KLAUS_UPDATE_KEY_FILE ?? join(homedir(), '.tauri/klaus-updater.key'),
      password,
    };
    if (values.remote) {
      const remote = new SshReleaseStore({
        edition: values.edition,
        host: values['ssh-host'] ?? process.env.KLAUS_SSH_HOST,
        directory: values['remote-dir'] ?? process.env.KLAUS_REMOTE_RELEASE_DIR,
        environmentFile: process.env.KLAUS_REMOTE_ENV_FILE,
        service: process.env.KLAUS_REMOTE_SERVICE,
        legacyBridge: Boolean(values['legacy-bridge']),
      });
      console.log(JSON.stringify(await renewRemoteRelease({
        edition: values.edition,
        out: values.out,
        origin: values.origin,
        artifactOrigin: values['artifact-origin'],
        lifetimeDays: Number(values['lifetime-days']),
        ifPresent: Boolean(values['if-present']),
        skipRestart: Boolean(values['skip-restart']),
        skipVerifyHttp: Boolean(values['skip-verify-http']),
        signing,
      }, { remote })));
    } else {
      if (!values.directory || !values.out) throw new Error('--directory and --out are required');
      console.log(JSON.stringify(await renewReleaseMetadata({
        edition: values.edition,
        directory: values.directory,
        out: values.out,
        origin: values.origin,
        artifactOrigin: values['artifact-origin'],
        lifetimeDays: Number(values['lifetime-days']),
        signing,
      })));
    }
  } catch (error) { console.error(`[release-renew] ${error instanceof Error ? error.message : 'Metadata renewal failed'}`); process.exitCode = 1; }
}
