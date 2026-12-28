import { basename } from 'node:path';

export type PrivacyProtectionCategory =
  | 'password_manager'
  | 'device_mirroring'
  | 'terminal'
  | 'private_browser';

export interface PrivacyProtectionSubject {
  input?: string;
  name?: string;
  bundleId?: string;
  path?: string;
  windowTitle?: string;
}

export interface PrivacyProtectionVerdict {
  category: PrivacyProtectionCategory;
  reason: string;
}

/** Ten built-in macOS password-manager bundle identifiers blocked by default. */
export const PRIVACY_PASSWORD_MANAGER_BUNDLE_IDS = [
  'com.apple.keychainaccess',
  'com.apple.Passwords',
  'com.1password.1password',
  'com.1password.safari',
  'com.bitwarden.desktop',
  'com.dashlane.dashlanephonefinal',
  'com.lastpass.LastPass',
  'com.nordsec.nordpass',
  'me.proton.pass.electron',
  'me.proton.pass.catalyst',
] as const;

/** Device-mirroring and system security auth surfaces carrying sensitive credentials. */
export const PRIVACY_DEVICE_MIRRORING_BUNDLE_IDS = [
  'com.apple.ScreenContinuity',
  'com.apple.SecurityAgent',
  'com.apple.LocalAuthenticationRemoteService',
  'com.apple.UserNotificationCenter',
] as const;

/** Eight built-in macOS terminal bundle identifiers blocked by default. */
export const PRIVACY_TERMINAL_BUNDLE_IDS = [
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  'dev.warp.Warp-Stable',
  'net.kovidgoyal.kitty',
  'com.github.wez.wezterm',
  'com.mitchellh.ghostty',
  'com.raphaelamorim.rio',
  'dev.commandline.waveterm',
] as const;

/** Browsers whose windows are always treated as private browsing surfaces. */
export const PRIVACY_ALWAYS_PRIVATE_BROWSER_BUNDLE_IDS = [
  'com.duckduckgo.macos.browser',
] as const;

/** Cross-platform executable and display names for password managers. */
export const PRIVACY_PASSWORD_MANAGER_NAMES = [
  '1password',
  'bitwarden',
  'dashlane',
  'lastpass',
  'nordpass',
  'protonpass',
  'proton pass',
  'keepass',
  'keepassxc',
  'keychain access',
  'passwords',
] as const;

/** Cross-platform executable and display names for terminals. */
export const PRIVACY_TERMINAL_NAMES = [
  'terminal',
  'iterm',
  'iterm2',
  'warp',
  'kitty',
  'wezterm',
  'wezterm-gui',
  'ghostty',
  'rio',
  'waveterm',
  'windowsterminal',
  'wt',
  'cmd',
  'powershell',
  'pwsh',
  'conhost',
  'alacritty',
  'mintty',
] as const;

/** Multi-language unambiguous private/incognito window-title indicators. */
export const PRIVATE_BROWSING_TITLE_INDICATORS = [
  'private browsing',
  'inprivate',
  'incognito',
  'private window',
  'navigation privée',
  'privates surfen',
  'inkognito',
  'navegación privada',
  'navigazione anonima',
  'navigazione in incognito',
  'navegação privada',
  'privénavigatie',
  'tryb prywatny',
  'режим инкогнито',
  'приватный просмотр',
  'privatno pregledavanje',
  'gizli pencere',
  'gizli gezinme',
  'privat surf',
  'privat vindue',
  'privat vindu',
  'yksityinen selaus',
  'anonymní okno',
  'inkognitó mód',
  'fereastră privată',
  'duyệt web riêng tư',
  'cửa sổ ẩn danh',
  'โหมดไม่ระบุตัวตน',
  'التصفح الخاص',
  'ιδιωτική περιήγηση',
  'プライベートブラウズ',
  'プライベート',
  'シークレット',
  '시크릿',
  '사생활 보호',
  '无痕浏览',
  '無痕瀏覽',
  '无痕模式',
  '無痕模式',
  '无痕窗口',
  '無痕視窗',
  '隐私浏览',
  '隱私瀏覽',
  '隐私窗口',
  '隱私視窗',
  '私密浏览',
  '私密瀏覽',
  '私人浏览',
  '私人瀏覽',
] as const;

/** Short localized indicators matched only when the owning app is a browser. */
const BROWSER_ONLY_PRIVATE_INDICATORS = [
  '(private)',
  '[private]',
  '- private',
  '— private',
  '– private',
  '无痕',
  '無痕',
  'gizli',
] as const;

const KNOWN_BROWSER_BUNDLE_IDS = new Set([
  'com.apple.safari',
  'com.apple.safaritechnologypreview',
  'com.google.chrome',
  'com.google.chrome.canary',
  'com.google.chrome.beta',
  'com.google.chrome.dev',
  'org.chromium.chromium',
  'com.microsoft.edgemac',
  'com.microsoft.edgemac.beta',
  'com.microsoft.edgemac.dev',
  'com.microsoft.edgemac.canary',
  'org.mozilla.firefox',
  'org.mozilla.firefoxdeveloperedition',
  'org.mozilla.nightly',
  'com.brave.browser',
  'com.brave.browser.beta',
  'com.brave.browser.nightly',
  'company.thebrowser.browser',
  'com.operasoftware.opera',
  'com.vivaldi.vivaldi',
  'com.kagi.kagimacos',
  'app.zen-browser.zen',
  'com.duckduckgo.macos.browser',
  'com.operasoftware.operagx',
  'org.torproject.torbrowser',
  'net.mullvad.mullvadbrowser',
  'org.mozilla.librewolf',
  'one.ablaze.floorp',
  'net.waterfox.waterfox',
  'ru.yandex.desktop.yandex-browser',
  'com.naver.whale',
  'com.sigmaos.sigmaos.macos',
  'com.sidekick.browser',
]);

const KNOWN_BROWSER_NAMES = new Set([
  'safari',
  'google chrome',
  'chrome',
  'chromium',
  'microsoft edge',
  'msedge',
  'edge',
  'firefox',
  'brave',
  'brave browser',
  'arc',
  'opera',
  'vivaldi',
  'orion',
  'zen',
  'duckduckgo',
  'waterfox',
  'librewolf',
  'floorp',
]);

const PASSWORD_MANAGER_BUNDLE_SET = new Set(PRIVACY_PASSWORD_MANAGER_BUNDLE_IDS.map(id => id.toLowerCase()));
const DEVICE_MIRRORING_BUNDLE_SET = new Set(PRIVACY_DEVICE_MIRRORING_BUNDLE_IDS.map(id => id.toLowerCase()));
const TERMINAL_BUNDLE_SET = new Set(PRIVACY_TERMINAL_BUNDLE_IDS.map(id => id.toLowerCase()));
const ALWAYS_PRIVATE_BROWSER_BUNDLE_SET = new Set(PRIVACY_ALWAYS_PRIVATE_BROWSER_BUNDLE_IDS.map(id => id.toLowerCase()));
const PASSWORD_MANAGER_NAME_SET = new Set<string>(PRIVACY_PASSWORD_MANAGER_NAMES);
const TERMINAL_NAME_SET = new Set<string>(PRIVACY_TERMINAL_NAMES);

function normalizeNameToken(raw: string | undefined): string {
  if (!raw) return '';
  let token = raw.trim().toLowerCase();
  if (token.startsWith('bundle:')) token = token.slice(7).trim();
  else if (token.startsWith('path:')) token = basename(token.slice(5).trim());
  if (token.includes('/') || token.includes('\\')) {
    const parts = token.split(/[/\\]/).filter(Boolean);
    token = parts[parts.length - 1] ?? token;
  }
  token = token.replace(/\.(?:app|exe)$/i, '').trim();
  return token;
}

function candidateBundleIds(subject: PrivacyProtectionSubject): string[] {
  const out: string[] = [];
  if (subject.bundleId?.trim()) out.push(subject.bundleId.trim().toLowerCase());
  const rawInput = subject.input?.trim();
  if (rawInput) {
    if (rawInput.toLowerCase().startsWith('bundle:')) {
      out.push(rawInput.slice(7).trim().toLowerCase());
    } else if (/^[a-z0-9-]+(?:\.[a-z0-9_-]+){2,}$/i.test(rawInput)) {
      out.push(rawInput.toLowerCase());
    }
  }
  return out;
}

function candidateNames(subject: PrivacyProtectionSubject): string[] {
  const out = new Set<string>();
  for (const raw of [subject.name, subject.input, subject.path]) {
    const token = normalizeNameToken(raw);
    if (token) out.add(token);
  }
  return [...out];
}

export function isBrowserIdentity(subject: PrivacyProtectionSubject): boolean {
  for (const bundle of candidateBundleIds(subject)) {
    if (KNOWN_BROWSER_BUNDLE_IDS.has(bundle)) return true;
  }
  for (const name of candidateNames(subject)) {
    if (KNOWN_BROWSER_NAMES.has(name)) return true;
  }
  return false;
}

export function isPrivateBrowsingWindowTitle(
  title: string | undefined,
  subject?: PrivacyProtectionSubject,
): boolean {
  if (!title || !title.trim()) return false;
  const lower = title.toLowerCase();
  if (PRIVATE_BROWSING_TITLE_INDICATORS.some(marker => lower.includes(marker))) {
    return true;
  }
  if (subject && isBrowserIdentity(subject)) {
    return BROWSER_ONLY_PRIVATE_INDICATORS.some(marker => lower.includes(marker));
  }
  return false;
}

/**
 * Evaluate built-in privacy & safety protection for an application or window.
 * Covers password managers, device mirroring, terminal emulators, and
 * multi-language private/incognito browser windows.
 */
export function evaluatePrivacyProtection(
  subject: PrivacyProtectionSubject,
): PrivacyProtectionVerdict | null {
  const label = subject.name?.trim() || subject.input?.trim() || subject.bundleId?.trim() || 'this application';
  const bundles = candidateBundleIds(subject);
  const names = candidateNames(subject);

  if (bundles.some(id => PASSWORD_MANAGER_BUNDLE_SET.has(id))
    || names.some(name => PASSWORD_MANAGER_NAME_SET.has(name))) {
    return {
      category: 'password_manager',
      reason: `Computer Use is blocked from accessing password manager '${label}' for privacy and security reasons.`,
    };
  }

  if (bundles.some(id => DEVICE_MIRRORING_BUNDLE_SET.has(id))) {
    return {
      category: 'device_mirroring',
      reason: `Computer Use is blocked from accessing device mirroring app '${label}' for privacy and security reasons.`,
    };
  }

  if (bundles.some(id => ALWAYS_PRIVATE_BROWSER_BUNDLE_SET.has(id))
    || names.includes('duckduckgo')
    || isPrivateBrowsingWindowTitle(subject.windowTitle, subject)) {
    return {
      category: 'private_browser',
      reason: `Computer Use is blocked from observing or controlling private browsing window in '${label}' for privacy reasons.`,
    };
  }

  if (bundles.some(id => TERMINAL_BUNDLE_SET.has(id))
    || names.some(name => TERMINAL_NAME_SET.has(name))) {
    return {
      category: 'terminal',
      reason: `Computer Use is blocked from operating terminal app '${label}' by default for safety reasons; use dedicated shell tools instead.`,
    };
  }

  return null;
}

/** Password managers, device mirroring, terminals, and private browsers cannot be saved as always-allowed. */
export function isPrivacyProtectedApp(subject: PrivacyProtectionSubject): boolean {
  return evaluatePrivacyProtection(subject) !== null;
}
