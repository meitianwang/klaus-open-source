import type { App, AutoUpdater } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { chmod, lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { PendingUpdate, UpdateInstallPhase, UpdateInstaller } from './service';
import { acceptedUpdateApplications, UPDATE_APPLICATION } from './policy';

const execute = promisify(execFile);

const CROSS_BUNDLE_MAC_SWAP_SCRIPT = [
  'i=0',
  'while kill -0 "$KLAUS_OLD_PID" 2>/dev/null; do',
  '  i=$((i + 1))',
  '  [ "$i" -ge 150 ] && exit 1',
  '  /bin/sleep 0.2',
  'done',
  'TMP_TARGET="${KLAUS_TARGET_APP}.updating.$$"',
  '/bin/rm -rf "$TMP_TARGET" 2>/dev/null || true',
  '/usr/bin/ditto "$KLAUS_STAGE_APP" "$TMP_TARGET" || exit 1',
  '/usr/bin/xattr -dr com.apple.quarantine "$TMP_TARGET" 2>/dev/null || true',
  'if [ -e "$KLAUS_TARGET_APP" ]; then',
  '  BACKUP_TARGET="${KLAUS_TARGET_APP}.previous.$$"',
  '  /bin/mv "$KLAUS_TARGET_APP" "$BACKUP_TARGET" || { /bin/rm -rf "$TMP_TARGET"; exit 1; }',
  '  if ! /bin/mv "$TMP_TARGET" "$KLAUS_TARGET_APP"; then',
  '    /bin/mv "$BACKUP_TARGET" "$KLAUS_TARGET_APP" 2>/dev/null || true',
  '    /bin/rm -rf "$TMP_TARGET" 2>/dev/null || true',
  '    exit 1',
  '  fi',
  '  /bin/rm -rf "$BACKUP_TARGET" 2>/dev/null || true',
  'else',
  '  /bin/mv "$TMP_TARGET" "$KLAUS_TARGET_APP" || { /bin/rm -rf "$TMP_TARGET"; exit 1; }',
  'fi',
  'if [ "$KLAUS_OLD_APP" != "$KLAUS_TARGET_APP" ] && [ -e "$KLAUS_OLD_APP" ]; then',
  '  /bin/rm -rf "$KLAUS_OLD_APP" 2>/dev/null || true',
  'fi',
  '/bin/rm -rf "$KLAUS_STAGE_ROOT" 2>/dev/null || true',
  'if [ "${KLAUS_NO_RELAUNCH:-0}" != "1" ]; then /usr/bin/open -n "$KLAUS_TARGET_APP" >/dev/null 2>&1 || /usr/bin/open "$KLAUS_TARGET_APP" >/dev/null 2>&1; fi',
].join('\n');

export interface PlatformIdentity {
  platform: 'darwin' | 'win32';
  executable: string;
  application?: string;
  acceptedApplications?: readonly string[];
  teamId?: string;
  publisher?: string;
  windowsAuthenticode?: 'not-configured';
}

export interface FileIdentitySnapshot {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

function defaultStatFile(path: string): FileIdentitySnapshot | null {
  try {
    const stat = statSync(path);
    return {
      dev: Number(stat.dev),
      ino: Number(stat.ino),
      size: Number(stat.size),
      mtimeMs: Number(stat.mtimeMs),
    };
  } catch {
    return null;
  }
}

async function defaultExtractMacZip(zipPath: string, destinationDir: string, signal: AbortSignal): Promise<void> {
  await execute('/usr/bin/ditto', ['-x', '-k', zipPath, destinationDir], {
    signal,
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
  });
}

export function assertMacApplicationSignature(
  details: string,
  identity: Pick<PlatformIdentity, 'teamId' | 'application' | 'acceptedApplications'>,
): void {
  const lines = details.split(/\r?\n/);
  if (!lines.includes(`TeamIdentifier=${identity.teamId}`) || !/^Authority=Developer ID Application: /m.test(details)) {
    throw new Error('The application is not signed by its pinned Developer ID team');
  }
  const accepted = acceptedUpdateApplications({
    application: identity.application,
    acceptedApplications: identity.acceptedApplications,
  });
  if (!accepted.some(appId => lines.includes(`Identifier=${appId}`))) {
    throw new Error('The application belongs to another desktop edition');
  }
}

/** The signed installed policy decides OS verification; feed data cannot choose it. */
export async function verifyPlatformSignature(path: string, identity: PlatformIdentity, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (identity.platform === 'darwin') {
    if (!/^[A-Z0-9]{10}$/.test(identity.teamId ?? '')) throw new Error('The installed app has no pinned Apple team');
    try { await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', path], { signal, timeout: 60_000, maxBuffer: 1024 * 1024 }); }
    catch (cause) { signal?.throwIfAborted(); throw new Error('The macOS application code signature is invalid', { cause }); }
    const result = await execute('/usr/bin/codesign', ['-d', '--verbose=4', path], { signal, timeout: 30_000, maxBuffer: 1024 * 1024 });
    assertMacApplicationSignature(result.stderr, identity);
    return;
  }
  if (identity.windowsAuthenticode !== undefined) {
    if (identity.windowsAuthenticode !== 'not-configured' || identity.publisher !== undefined) throw new Error('Invalid installed Windows Authenticode policy');
    return;
  }
  if (!identity.publisher?.trim()) throw new Error('The installed app has no pinned Windows publisher');
  // Pass the filename as data through the environment, never through PowerShell source.
  // No output-encoding statement here: creating an encoding object is forbidden under
  // Constrained Language Mode, and the certificate subject and status are ASCII, so the
  // OEM code page cannot corrupt them.
  const command = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $s=Get-AuthenticodeSignature -LiteralPath $env:KLAUS_VERIFY_UPDATE_FILE; [pscustomobject]@{subject=$s.SignerCertificate.Subject; status=[string]$s.Status}|ConvertTo-Json -Compress";
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = await execute(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { env: { ...process.env, KLAUS_VERIFY_UPDATE_FILE: resolve(path) }, signal, windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 }).catch(cause => { signal?.throwIfAborted(); throw new Error('Unable to verify the Windows Authenticode signature', { cause }); });
  const certificate = JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim()) as { subject?: unknown; status?: unknown };
  if (certificate.status !== 'Valid') throw new Error(`Invalid Windows Authenticode signature (${String(certificate.status)})`);
  if (certificate.subject !== identity.publisher) throw new Error('The update is not signed by the installed Windows publisher');
}

/** Closed by its owner on success, error, cancellation and application shutdown. */
export async function serveVerifiedMacUpdate(update: PendingUpdate): Promise<{ url: string; close: () => Promise<void> }> {
  if (update.proof.release.artifact.kind !== 'mac-zip') throw new Error('Squirrel.Mac accepts only a verified Electron ZIP');
  const token = randomBytes(32).toString('hex');
  const feedPath = `/${token}/feed`, artifactPath = `/${token}/update.zip`;
  let origin = '';
  const server = createServer((request, response) => {
    if (request.headers.origin || request.headers.host !== origin.slice('http://'.length) || !['GET', 'HEAD'].includes(request.method ?? '')) { response.writeHead(403).end(); return; }
    if (request.url === feedPath) {
      const bytes = Buffer.from(JSON.stringify({ url: `${origin}${artifactPath}`, name: update.proof.release.version, notes: '', pub_date: update.proof.release.publishedAt }));
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': bytes.length, 'Cache-Control': 'no-store' });
      response.end(request.method === 'HEAD' ? undefined : bytes); return;
    }
    if (request.url !== artifactPath) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': update.proof.release.artifact.size, 'Cache-Control': 'no-store' });
    if (request.method === 'HEAD') { response.end(); return; }
    const stream = createReadStream(update.file);
    stream.on('error', () => response.destroy()); response.on('close', () => stream.destroy()); stream.pipe(response);
  });
  await new Promise<void>((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolveListen(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') { await closeServer(server); throw new Error('Unable to start the private update handoff'); }
  origin = `http://127.0.0.1:${address.port}`;
  return { url: `${origin}${feedPath}`, close: () => closeServer(server) };
}
function closeServer(server: Server): Promise<void> {
  return new Promise(resolveClose => { server.close(() => resolveClose()); server.closeAllConnections(); });
}

interface PreparedUpdateState {
  digest: string;
  file: string;
  fileStat: FileIdentitySnapshot | null;
  macStaged: boolean;
  macTransitionRoot?: string;
  macTransitionBundle?: string;
}

/** Mac swaps belong to Squirrel.Mac (or verified ditto bundle swap across application IDs); Windows runs the full, signed per-user NSIS installer. */
export class PlatformUpdateInstaller implements UpdateInstaller {
  private bridge?: Awaited<ReturnType<typeof serveVerifiedMacUpdate>>;
  private abort?: AbortController;
  private handingOff = false;
  private prepared?: PreparedUpdateState;
  private readonly launchExeStat: FileIdentitySnapshot | null;
  private readonly statFile: (path: string) => FileIdentitySnapshot | null;
  private readonly extractMacZip: (zipPath: string, destinationDir: string, signal: AbortSignal) => Promise<void>;

  constructor(private readonly options: {
    identity: PlatformIdentity;
    app: Pick<App, 'quit' | 'once'> & Partial<Pick<App, 'relaunch'>>;
    autoUpdater: AutoUpdater;
    timeoutMs?: number;
    log: (message: string) => void;
    prepareToQuit: () => Promise<void>;
    installationFailedAfterPrepare: (error: unknown, staged: boolean) => void;
  }, private readonly system: {
    verifySignature: typeof verifyPlatformSignature;
    spawnInstaller: typeof spawn;
    statFile?: (path: string) => FileIdentitySnapshot | null;
    extractMacZip?: (zipPath: string, destinationDir: string, signal: AbortSignal) => Promise<void>;
  } = { verifySignature: verifyPlatformSignature, spawnInstaller: spawn }) {
    this.statFile = system.statFile ?? defaultStatFile;
    this.extractMacZip = system.extractMacZip ?? defaultExtractMacZip;
    this.launchExeStat = this.statFile(options.identity.executable);
    // Electron exposes no cancel for a native Squirrel check. Keep one error
    // listener until app quit so a late cancellation error cannot be unhandled.
    const logError = (error: Error) => options.log(`Native update error: ${error.message}`);
    options.autoUpdater.on('error', logError);
    options.app.once('quit', () => options.autoUpdater.removeListener('error', logError));
  }

  private removeTransitionStaging(root?: string): void {
    if (!root || this.handingOff) return;
    void rm(root, { recursive: true, force: true }).catch(() => {});
  }

  clearPrepared(): void {
    const previousRoot = this.prepared?.macTransitionRoot;
    this.prepared = undefined;
    this.removeTransitionStaging(previousRoot);
  }

  private assertAcceptedTargetApplication(targetApplication: string): boolean {
    const identity = this.options.identity;
    const primary = identity.application ?? UPDATE_APPLICATION;
    const accepted = acceptedUpdateApplications({
      application: primary,
      acceptedApplications: identity.acceptedApplications,
    });
    if (!accepted.includes(targetApplication)) {
      throw new Error('The update belongs to another desktop edition');
    }
    return targetApplication !== primary;
  }

  private executableReplacedOnDisk(): boolean {
    if (this.options.identity.platform !== 'darwin' || !this.launchExeStat) return false;
    const current = this.statFile(this.options.identity.executable);
    if (!current) return false;
    return current.dev !== this.launchExeStat.dev || current.ino !== this.launchExeStat.ino;
  }

  private isPreparedFor(update: PendingUpdate): boolean {
    if (!this.prepared) return false;
    if (this.prepared.digest !== update.proof.digest || this.prepared.file !== update.file) return false;
    if (!this.prepared.fileStat) return true;
    const current = this.statFile(update.file);
    if (!current) return false;
    return current.size === this.prepared.fileStat.size
      && current.mtimeMs === this.prepared.fileStat.mtimeMs
      && current.ino === this.prepared.fileStat.ino;
  }

  private async stageCrossApplicationMacUpdate(
    update: PendingUpdate,
    targetApplication: string,
    combined: AbortSignal,
  ): Promise<{ root: string; bundle: string }> {
    if (update.proof.release.artifact.kind !== 'mac-zip') {
      throw new Error('Squirrel.Mac accepts only a verified Electron ZIP');
    }
    const stagingRoot = await mkdtemp(join(dirname(update.file), 'mac-transition-'));
    try {
      await chmod(stagingRoot, 0o700);
      await this.extractMacZip(update.file, stagingRoot, combined);
      combined.throwIfAborted();
      const entries = await readdir(stagingRoot, { withFileTypes: true });
      const appDirs = entries.filter(entry => !entry.isSymbolicLink() && entry.isDirectory() && entry.name.endsWith('.app'));
      if (appDirs.length !== 1) {
        throw new Error('The macOS update archive must contain exactly one application bundle');
      }
      const bundlePath = join(stagingRoot, appDirs[0]!.name);
      const stat = await lstat(bundlePath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('The macOS update bundle is not a regular directory');
      }
      await this.system.verifySignature(
        bundlePath,
        {
          ...this.options.identity,
          application: targetApplication,
          acceptedApplications: [targetApplication],
        },
        combined,
      );
      combined.throwIfAborted();
      return { root: stagingRoot, bundle: bundlePath };
    } catch (error) {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  private async stageMacUpdate(update: PendingUpdate, combined: AbortSignal): Promise<void> {
    this.bridge = await serveVerifiedMacUpdate(update);
    const native = this.options.autoUpdater;
    await new Promise<void>((resolveStaged, reject) => {
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onDone = () => { cleanup(); resolveStaged(); };
      const onAbort = () => { cleanup(); reject(combined.reason); };
      const cleanup = () => {
        native.removeListener('error', onError);
        native.removeListener('update-downloaded', onDone);
        combined.removeEventListener('abort', onAbort);
      };
      native.once('error', onError);
      native.once('update-downloaded', onDone);
      combined.addEventListener('abort', onAbort, { once: true });
      if (combined.aborted) { onAbort(); return; }
      try {
        native.setFeedURL({ url: this.bridge!.url });
        native.checkForUpdates();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  /**
   * Background preparation executed right after download verification so clicking
   * "Restart to update" can skip synchronous archive extraction and signature scans.
   */
  async prepare(update: PendingUpdate, signal: AbortSignal): Promise<void> {
    if (this.isPreparedFor(update)) return;
    if (this.abort || this.handingOff) throw new Error('A platform update is already running');
    const abort = new AbortController(); this.abort = abort;
    const combined = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(this.options.timeoutMs ?? 5 * 60_000)]);
    try {
      const identity = this.options.identity;
      const targetApplication = update.proof.release.application;
      const isCrossApplication = this.assertAcceptedTargetApplication(targetApplication);
      const installedTarget = identity.platform === 'darwin'
        ? resolve(identity.executable, '../../..')
        : identity.executable;
      await this.system.verifySignature(
        installedTarget,
        { ...identity, acceptedApplications: [identity.application ?? UPDATE_APPLICATION] },
        combined,
      );
      combined.throwIfAborted();

      if (identity.platform === 'win32') {
        if (update.proof.release.artifact.kind !== 'nsis') throw new Error('Windows update is not a full NSIS installer');
        await this.system.verifySignature(update.file, identity, combined);
        combined.throwIfAborted();
        this.clearPrepared();
        this.prepared = {
          digest: update.proof.digest,
          file: update.file,
          fileStat: this.statFile(update.file),
          macStaged: false,
        };
        return;
      }

      if (isCrossApplication) {
        const transition = await this.stageCrossApplicationMacUpdate(update, targetApplication, combined);
        this.clearPrepared();
        this.prepared = {
          digest: update.proof.digest,
          file: update.file,
          fileStat: this.statFile(update.file),
          macStaged: false,
          macTransitionRoot: transition.root,
          macTransitionBundle: transition.bundle,
        };
        return;
      }

      if (this.executableReplacedOnDisk()) {
        this.clearPrepared();
        this.prepared = {
          digest: update.proof.digest,
          file: update.file,
          fileStat: this.statFile(update.file),
          macStaged: false,
        };
        return;
      }

      await this.stageMacUpdate(update, combined);
      combined.throwIfAborted();
      this.clearPrepared();
      this.prepared = {
        digest: update.proof.digest,
        file: update.file,
        fileStat: this.statFile(update.file),
        macStaged: true,
      };
    } catch (error) {
      this.clearPrepared();
      this.options.log(`Background update preparation failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      await this.bridge?.close();
      this.bridge = undefined;
      if (this.abort === abort) this.abort = undefined;
    }
  }

  async install(update: PendingUpdate, signal: AbortSignal, onPhase?: (phase: UpdateInstallPhase) => void): Promise<void> {
    if (this.abort || this.handingOff) throw new Error('A platform update is already running');
    const abort = new AbortController(); this.abort = abort;
    const combined = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(this.options.timeoutMs ?? 5 * 60_000)]);
    let preparing = false, staged = false;
    try {
      const identity = this.options.identity;
      const targetApplication = update.proof.release.application;
      const isCrossApplication = this.assertAcceptedTargetApplication(targetApplication);

      if (identity.platform === 'darwin' && !isCrossApplication && this.executableReplacedOnDisk()) {
        await this.system.verifySignature(
          resolve(identity.executable, '../../..'),
          { ...identity, acceptedApplications: [identity.application ?? UPDATE_APPLICATION] },
          combined,
        );
        combined.throwIfAborted();
        onPhase?.('installing');
        preparing = true;
        await this.options.prepareToQuit();
        combined.throwIfAborted();
        onPhase?.('restarting');
        this.handingOff = true;
        this.quitAfterHandoff(() => {
          this.options.app.relaunch?.({ execPath: identity.executable });
          this.options.app.quit();
        }, false);
        return;
      }

      if (identity.platform === 'win32') {
        if (update.proof.release.artifact.kind !== 'nsis') throw new Error('Windows update is not a full NSIS installer');
        if (!this.isPreparedFor(update)) {
          await this.system.verifySignature(identity.executable, identity, combined);
          combined.throwIfAborted();
          await this.system.verifySignature(update.file, identity, combined);
          combined.throwIfAborted();
        }
        onPhase?.('installing');
        preparing = true;
        await this.options.prepareToQuit();
        combined.throwIfAborted();
        onPhase?.('restarting');
        // Same-application updates pass `/D=<current-dir>` as the unquoted tail argument so custom
        // install paths stay pinned. Cross-application transitions (`Klaus International` -> `Klaus`)
        // omit `/D` so the unified NSIS installer lands in its canonical `%LOCALAPPDATA%\Programs\Klaus`
        // directory while retiring the legacy international directory and shortcuts via `installer.nsh`.
        const installerArgs = isCrossApplication
          ? ['--updated', '--force-run']
          : ['--updated', '--force-run', `/D=${dirname(identity.executable)}`];
        const child = this.system.spawnInstaller(
          update.file,
          installerArgs,
          { detached: true, stdio: 'ignore', windowsHide: false, windowsVerbatimArguments: !isCrossApplication },
        );
        await new Promise<void>((resolveSpawn, reject) => { child.once('spawn', resolveSpawn); child.once('error', reject); });
        child.on('error', error => this.options.log(`Update installer process error: ${error.message}`)); child.unref();
        this.handingOff = true;
        this.quitAfterHandoff(() => this.options.app.quit(), false);
      } else if (isCrossApplication) {
        const currentBundle = resolve(identity.executable, '../../..');
        let transitionRoot = this.isPreparedFor(update) ? this.prepared?.macTransitionRoot : undefined;
        let transitionBundle = this.isPreparedFor(update) ? this.prepared?.macTransitionBundle : undefined;
        if (transitionRoot && transitionBundle) {
          await this.system.verifySignature(
            currentBundle,
            { ...identity, acceptedApplications: [identity.application ?? UPDATE_APPLICATION] },
            combined,
          );
          combined.throwIfAborted();
          await this.system.verifySignature(
            transitionBundle,
            { ...identity, application: targetApplication, acceptedApplications: [targetApplication] },
            combined,
          );
          combined.throwIfAborted();
        } else {
          await this.system.verifySignature(
            currentBundle,
            { ...identity, acceptedApplications: [identity.application ?? UPDATE_APPLICATION] },
            combined,
          );
          combined.throwIfAborted();
          const stagedTransition = await this.stageCrossApplicationMacUpdate(update, targetApplication, combined);
          transitionRoot = stagedTransition.root;
          transitionBundle = stagedTransition.bundle;
        }
        const targetBundle = join(dirname(currentBundle), basename(transitionBundle));
        onPhase?.('installing');
        preparing = true;
        await this.options.prepareToQuit();
        combined.throwIfAborted();
        onPhase?.('restarting');
        const child = this.system.spawnInstaller(
          '/bin/sh',
          ['-c', CROSS_BUNDLE_MAC_SWAP_SCRIPT],
          {
            detached: true,
            stdio: 'ignore',
            env: {
              ...process.env,
              KLAUS_OLD_PID: String(process.pid),
              KLAUS_OLD_APP: currentBundle,
              KLAUS_STAGE_ROOT: transitionRoot,
              KLAUS_STAGE_APP: transitionBundle,
              KLAUS_TARGET_APP: targetBundle,
            },
          },
        );
        await new Promise<void>((resolveSpawn, reject) => { child.once('spawn', resolveSpawn); child.once('error', reject); });
        child.on('error', error => this.options.log(`Update bundle swap process error: ${error.message}`));
        child.unref();
        this.handingOff = true;
        this.quitAfterHandoff(() => this.options.app.quit(), false);
      } else {
        if (this.isPreparedFor(update) && this.prepared?.macStaged) {
          staged = true;
        } else {
          await this.system.verifySignature(
            resolve(identity.executable, '../../..'),
            { ...identity, acceptedApplications: [identity.application ?? UPDATE_APPLICATION] },
            combined,
          );
          combined.throwIfAborted();
          await this.stageMacUpdate(update, combined);
          staged = true;
        }
        onPhase?.('installing');
        preparing = true;
        await this.options.prepareToQuit();
        combined.throwIfAborted();
        onPhase?.('restarting');
        this.handingOff = true;
        // Native update-downloaded means Squirrel accepted the downloaded app's code
        // signature against this app's signing requirement, before a bundle swap.
        this.quitAfterHandoff(() => this.options.autoUpdater.quitAndInstall(), true);
      }
    } catch (error) {
      this.options.log(`Update installation failed: ${error instanceof Error ? error.message : String(error)}`);
      if (preparing) this.options.installationFailedAfterPrepare(error, staged);
      throw error;
    } finally {
      await this.bridge?.close(); this.bridge = undefined;
      if (this.abort === abort) this.abort = undefined;
    }
  }
  private quitAfterHandoff(quit: () => void, staged: boolean): void {
    setImmediate(() => {
      try { quit(); }
      catch (error) {
        this.options.log(`Update handoff failed: ${String(error)}`);
        this.options.installationFailedAfterPrepare(error, staged);
      }
    });
  }
  async installOnQuit(update: PendingUpdate, signal: AbortSignal): Promise<void> {
    if (this.abort || this.handingOff) return;
    const abort = new AbortController();
    this.abort = abort;
    const timeoutMs = Math.min(this.options.timeoutMs ?? 5_000, 5_000);
    const combined = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(timeoutMs)]);
    const awaitSpawn = (child: ReturnType<typeof spawn>): Promise<void> =>
      new Promise<void>((resolveSpawn, rejectSpawn) => {
        if (combined.aborted) {
          rejectSpawn(combined.reason instanceof Error ? combined.reason : new Error('Quit install timed out'));
          return;
        }
        const onAbort = (): void => {
          cleanup();
          rejectSpawn(combined.reason instanceof Error ? combined.reason : new Error('Quit install timed out'));
        };
        const onSpawn = (): void => { cleanup(); resolveSpawn(); };
        const onError = (error: Error): void => { cleanup(); rejectSpawn(error); };
        const cleanup = (): void => {
          combined.removeEventListener('abort', onAbort);
          child.off('spawn', onSpawn);
          child.off('error', onError);
        };
        combined.addEventListener('abort', onAbort, { once: true });
        child.once('spawn', onSpawn);
        child.once('error', onError);
      });
    try {
      const identity = this.options.identity;
      const targetApplication = update.proof.release.application;
      const isCrossApplication = this.assertAcceptedTargetApplication(targetApplication);

      if (identity.platform === 'darwin' && !isCrossApplication && this.executableReplacedOnDisk()) {
        this.handingOff = true;
        return;
      }

      if (identity.platform === 'win32') {
        if (update.proof.release.artifact.kind !== 'nsis') {
          throw new Error('Windows update is not a full NSIS installer');
        }
        if (!this.isPreparedFor(update)) {
          await this.system.verifySignature(identity.executable, identity, combined);
          combined.throwIfAborted();
          await this.system.verifySignature(update.file, identity, combined);
          combined.throwIfAborted();
        }
        // Silent NSIS update without `--force-run` applies in the background after Klaus
        // exits, avoiding visible installer windows and unexpected relaunches on quit.
        const installerArgs = isCrossApplication
          ? ['/S', '--updated']
          : ['/S', '--updated', `/D=${dirname(identity.executable)}`];
        const child = this.system.spawnInstaller(
          update.file,
          installerArgs,
          { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: !isCrossApplication },
        );
        await awaitSpawn(child);
        child.on('error', error => this.options.log(`Update installer process error on quit: ${error.message}`));
        child.unref();
        this.handingOff = true;
        return;
      }

      if (isCrossApplication) {
        const currentBundle = resolve(identity.executable, '../../..');
        const transitionRoot = this.isPreparedFor(update) ? this.prepared?.macTransitionRoot : undefined;
        const transitionBundle = this.isPreparedFor(update) ? this.prepared?.macTransitionBundle : undefined;
        if (!transitionRoot || !transitionBundle) {
          throw new Error('Cross-application macOS update is not staged yet');
        }
        await this.system.verifySignature(
          currentBundle,
          { ...identity, acceptedApplications: [identity.application ?? UPDATE_APPLICATION] },
          combined,
        );
        combined.throwIfAborted();
        await this.system.verifySignature(
          transitionBundle,
          { ...identity, application: targetApplication, acceptedApplications: [targetApplication] },
          combined,
        );
        combined.throwIfAborted();
        const targetBundle = join(dirname(currentBundle), basename(transitionBundle));
        const child = this.system.spawnInstaller(
          '/bin/sh',
          ['-c', CROSS_BUNDLE_MAC_SWAP_SCRIPT],
          {
            detached: true,
            stdio: 'ignore',
            env: {
              ...process.env,
              KLAUS_OLD_PID: String(process.pid),
              KLAUS_OLD_APP: currentBundle,
              KLAUS_STAGE_ROOT: transitionRoot,
              KLAUS_STAGE_APP: transitionBundle,
              KLAUS_TARGET_APP: targetBundle,
              KLAUS_NO_RELAUNCH: '1',
            },
          },
        );
        await awaitSpawn(child);
        child.on('error', error => this.options.log(`Update bundle swap process error on quit: ${error.message}`));
        child.unref();
        this.handingOff = true;
        return;
      }

      if (this.isPreparedFor(update) && this.prepared?.macStaged) {
        // Squirrel.Mac already verified and staged this bundle during `prepare()` and
        // applies it on normal termination without relaunching the app.
        this.options.log('Prepared macOS update will finish installing on quit');
        this.handingOff = true;
        return;
      }

      throw new Error('macOS update is not staged yet');
    } catch (error) {
      this.options.log(`Quit-time update handoff skipped: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      await this.bridge?.close();
      this.bridge = undefined;
      if (this.abort === abort) this.abort = undefined;
    }
  }
  async dispose(): Promise<void> {
    if (!this.handingOff) {
      this.abort?.abort(new Error('Application is shutting down'));
      this.clearPrepared();
    }
    await this.bridge?.close();
    this.bridge = undefined;
  }
}
