import { app, dialog } from 'electron';
import { join, resolve } from 'node:path';
import { userInfo } from 'node:os';
import { configRootFrom } from './services/config-root';
import { currentDesktopEdition } from './services/desktop-edition';
import { claimDesktopProfileEdition } from './services/desktop-profile';
import { migrateLegacyInternationalProfile } from './app/legacy-international-migration';
import { nativeAddonPath } from './paths';
import { registerAppScheme } from './app/protocol';
import { describeStartupFailure } from './app/startup-failure';
import { createDesktopRuntime, type DesktopRuntime } from './app/runtime';
import { UpdateQuitState, withShutdownDeadline } from './updater/quit-state';
import { prepareWindowsProfile, type WindowsProfileResult } from './app/windows-profile';
import { ensureSettingsBackup } from './app/settings-backup';
import { instanceIdentity } from './app/instance-identity';
import { DesktopInstanceGuard, filterActivationArgv, instanceActivation, type InstanceActivation } from './native/instance-guard';
import { ensureSystemFileAssociations } from './app/file-associations';
import { notificationProbeRequested, runNotificationProbe } from './app/notifications';
import { runHeadlessBrowser } from './browser/headless-browser';
import { absorbPipeErrors, headlessBrowserRequested, safePipeWrite } from './browser/headless-browser-protocol';

absorbPipeErrors(process.stdout);
absorbPipeErrors(process.stderr);

function startDesktopApplication(): void {
const edition = currentDesktopEdition();
claimDesktopProfileEdition(configRootFrom(), edition);
app.setName(edition.productName);
app.setAppUserModelId(edition.application);
app.setPath('userData', join(configRootFrom(), 'electron'));
registerAppScheme();

let runtime: DesktopRuntime | undefined;
let quitReady = false;
let quitting = false;
const quitState = new UpdateQuitState();
let preparation: Promise<unknown> | undefined;
let startup: Promise<void> | undefined;
let ownershipFailure: Error | undefined;
if (!app.isPackaged) {
  process.on('SIGINT', () => app.quit());
  process.on('SIGTERM', () => app.quit());
  if (process.connected) {
    process.on('message', (message: unknown) => {
      if (!message || typeof message !== 'object' || !('type' in message)) return;
      if (message.type === 'klaus:dev:quit') app.quit();
      if (message.type === 'klaus:dev:reload' && runtime && !quitting && !runtime.window.isDestroyed()) runtime.window.webContents.reload();
    });
    process.on('disconnect', () => app.quit());
  }
}
const deepLinks = process.argv.filter(value => value.startsWith(edition.protocol + ':'));
const initialOpenPaths = (() => {
  try { return instanceActivation(filterActivationArgv(process.argv), edition.protocol).openPaths ?? []; }
  catch { return []; }
})();
const openPaths: string[] = [...initialOpenPaths];
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (runtime) runtime.openDeepLink(url);
  else deepLinks.push(url);
});
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (!filePath) return;
  if (runtime) runtime.openSystemPaths([filePath]);
  else openPaths.push(filePath);
});

function acquireInstance(): DesktopInstanceGuard | undefined {
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  try {
    const acquired = DesktopInstanceGuard.acquireSync({
      identity: instanceIdentity({ packaged: app.isPackaged, application: edition.application, configRoot: configRootFrom(), defaultConfigRoot: join(userInfo().homedir, edition.configDirectory), env: process.env }),
      protocol: edition.protocol,
      argv: filterActivationArgv(process.argv),
      addon: nativeAddonPath(),
    });
    if (acquired.acquired) return acquired.guard;
    if (!acquired.forwarded) dialog.showErrorBox('Klaus is already running', 'Quit the other Klaus application, including its background process, before starting this installation.');
    app.exit(acquired.forwarded ? 0 : 1);
  } catch (error) {
    dialog.showErrorBox('Klaus could not secure its data profile', error instanceof Error ? error.message : String(error));
    app.exit(1);
  }
  return undefined;
}

const notificationProbe = notificationProbeRequested();
const guard = notificationProbe ? undefined : acquireInstance();
if (notificationProbe) {
  void app.whenReady().then(async () => { app.exit((await runNotificationProbe()) ? 0 : 1); })
    .catch(error => { safePipeWrite(process.stderr, `notification probe failed: ${String(error)}\n`); app.exit(1); });
} else if (guard) {
  const activeConfigRoot = configRootFrom();
  const defaultConfigRoot = join(userInfo().homedir, edition.configDirectory);
  if (edition.legacyIdentity && resolve(activeConfigRoot) === resolve(defaultConfigRoot)) {
    try {
      migrateLegacyInternationalProfile({
        configRoot: activeConfigRoot,
        legacyConfigRoot: join(userInfo().homedir, '.klaus-international'),
      });
    } catch (error) {
      console.error('Klaus legacy international profile migration:', error);
    }
  }
  let windowsProfile: WindowsProfileResult | undefined;
  if (process.platform === 'win32') {
    try { windowsProfile = prepareWindowsProfile({ configRoot: configRootFrom(), appData: app.getPath('appData'), legacyUserDataDir: process.env.KLAUS_USER_DATA_DIR, legacyMigration: edition.legacyIdentity }); }
    catch (error) {
      try { guard.closeSync(); } catch (closeError) { console.error('Klaus instance startup cleanup:', closeError); }
      dialog.showErrorBox('Klaus could not prepare its profile', error instanceof Error ? error.message : String(error));
      app.exit(1);
    }
  }
  const activate = (activation: InstanceActivation): void => {
    if (quitting) return;
    guard.assertHeld();
    if (activation.openPaths?.length) {
      if (runtime) runtime.openSystemPaths(activation.openPaths);
      else openPaths.push(...activation.openPaths);
      if (!activation.deepLink) return;
    }
    runtime?.show();
    if (activation.deepLink) {
      if (runtime) runtime.openDeepLink(activation.deepLink);
      else deepLinks.push(activation.deepLink);
    }
  };
  app.on('second-instance', (_event, argv) => {
    try { activate(instanceActivation(filterActivationArgv(argv), edition.protocol)); } catch (error) { console.error('Klaus instance activation:', error); }
  });
  app.on('activate', () => runtime?.show());
  app.on('window-all-closed', () => { /* Closing a window keeps background work and the tray alive. */ });
  app.on('before-quit', event => {
    if (quitReady) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void (async () => {
      if (quitState.shouldSkipDrainBeforeQuit()) {
        await withShutdownDeadline(async () => {
          await preparation;
          if (app.isReady()) await startup;
          await runtime?.prepareUpdate();
        }, 6_000, error => console.error('Klaus update shutdown:', error));
        await withShutdownDeadline(() => guard.close(), 2_000, error => console.error('Klaus update instance shutdown:', error));
        quitReady = true;
        app.quit();
        return;
      }
      let failed = false;
      try {
        await preparation;
        if (app.isReady()) await startup;
        if (!ownershipFailure && !quitState.shouldAllowWithoutPrompt()) {
          const editors = [
            { key: 'design', title: 'Klaus could not save the interface design', service: runtime?.prototype },
            { key: 'video', title: 'Klaus could not close the video editor', service: runtime?.videoEditing },
            { key: 'ppt', title: 'Klaus could not save the presentation', service: runtime?.ppt },
            { key: 'design-canvas', title: 'Klaus could not save the design canvas', service: runtime?.design },
            { key: 'photo-editing', title: 'Klaus could not save the photo workspace', service: runtime?.photoEditing },
            { key: 'motion-graphics', title: 'Klaus could not close Motion Graphics', service: runtime?.motionGraphics },
            { key: 'equity-research', title: 'Klaus could not save the equity research workspace', service: runtime?.equityResearch },
          ];
          const restoreEditors = (): void => {
            for (const entry of editors) entry.service?.abortClosePreparation?.();
          };
          for (const entry of editors) {
            if (!entry.service) continue;
            try { await entry.service.prepareToClose(); }
            catch (error) {
              if (ownershipFailure) throw error;
              restoreEditors();
              quitting = false;
              console.error(`Klaus ${entry.key} save:`, error);
              runtime?.show();
              dialog.showErrorBox(entry.title, error instanceof Error ? error.message : String(error));
              return;
            }
          }
        }
        await runtime?.shutdown({ deferUpdaterDispose: true });
        if (!app.isPackaged && process.connected) await new Promise<void>(resolve => {
          process.send?.({ type: 'klaus:dev:closed', engineCount: runtime?.engine.liveProcessCount() ?? 0, native: runtime?.nativeCounts() }, () => resolve());
        });
      }
      catch (error) { failed = true; console.error('Klaus shutdown:', error); }
      // A failed data-owner shutdown retains the native lock until process exit.
      if (!failed) {
        try { await guard.close(); } catch (error) { failed = true; console.error('Klaus instance shutdown:', error); }
      }
      if (!failed && !ownershipFailure && !quitState.shouldAllowWithoutPrompt()) {
        await withShutdownDeadline(async () => { await runtime?.finishDeferredUpdaterQuit({ install: true }); }, 6_000, error => console.error('Klaus update on quit:', error));
      } else {
        await withShutdownDeadline(async () => { await runtime?.finishDeferredUpdaterQuit({ install: false }); }, 2_000, error => console.error('Klaus updater shutdown:', error));
      }
      quitReady = true;
      if ((failed || ownershipFailure) && !quitState.shouldAllowWithoutPrompt()) app.exit(1); else app.quit();
    })();
  });
  try {
    guard.listen({ onActivation: activate, onLost: error => {
      ownershipFailure = error;
      console.error('Klaus lost exclusive ownership of its data profile:', error);
      app.quit();
    } });
    guard.assertHeld();
    preparation = ensureSettingsBackup(configRootFrom());
  } catch (error) { preparation = Promise.reject(error); }
  startup = preparation.then(async () => {
    if (quitting) return;
    await app.whenReady();
    if (quitting) return;
    guard.assertHeld();
    // Reclaim only this edition's protocol so another installation cannot
    // receive its friend invitations or session activation links.
    if (app.isPackaged) app.setAsDefaultProtocolClient(edition.protocol);
    runtime = await createDesktopRuntime(app, {
      windowsProfile,
      quitState,
      beforeUpdateHandoff: async () => {
        await withShutdownDeadline(() => guard.close(), 2_000, error => console.error('Klaus update instance shutdown:', error));
        quitReady = true;
      },
    });
    if (!quitting) for (const url of deepLinks.splice(0)) runtime.openDeepLink(url);
    if (!quitting && openPaths.length) runtime.openSystemPaths(openPaths.splice(0));
    if (app.isPackaged && !quitting) {
      void ensureSystemFileAssociations({
        packaged: true,
        platform: process.platform,
        appVersion: app.getVersion(),
        executablePath: process.execPath,
        productName: edition.productName,
        applicationId: edition.application,
        configRoot: configRootFrom(),
      });
    }
    if (!app.isPackaged && process.connected && !quitting) process.send?.({ type: 'klaus:dev:ready', engines: runtime.engine.inspect().map(({ pid, generation }) => ({ pid, generation })) });
  }).catch(error => {
    dialog.showErrorBox('Klaus could not start', describeStartupFailure(error));
    app.quit();
  });
}
}

if (headlessBrowserRequested()) {
  runHeadlessBrowser();
} else {
  startDesktopApplication();
}
