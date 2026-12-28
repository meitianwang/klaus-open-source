export interface LoginItemSettingsReader {
  getLoginItemSettings(): { openAtLogin?: boolean; wasOpenedAsHidden?: boolean };
}

export interface LoginItemPlatformSettings {
  openAtLogin: boolean;
  openAsHidden?: boolean;
  args?: string[];
}

/**
 * Determine whether the desktop runtime should start hidden in the background
 * (e.g., LoginItem silent boot via macOS `wasOpenedAsHidden` or `--background`).
 */
export function shouldStartHidden(
  appLike: LoginItemSettingsReader,
  argv: readonly string[] = process.argv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (argv.includes('--background')) return true;
  if (platform === 'darwin') {
    try {
      return appLike.getLoginItemSettings().wasOpenedAsHidden === true;
    } catch {
      return false;
    }
  }
  return false;
}

/** Platform-specific Electron LoginItem settings enabling silent background startup on login. */
export function buildLoginItemSettings(
  enabled: boolean,
  platform: NodeJS.Platform = process.platform,
): LoginItemPlatformSettings {
  if (platform === 'darwin') {
    return { openAtLogin: enabled, openAsHidden: enabled };
  }
  if (platform === 'win32') {
    return { openAtLogin: enabled, args: enabled ? ['--background'] : [] };
  }
  return { openAtLogin: enabled };
}
