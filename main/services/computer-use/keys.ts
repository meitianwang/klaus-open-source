const modifiers: Record<string, string> = {
  super: 'super', meta: 'meta', cmd: 'cmd', command: 'command', controlormeta: 'controlormeta',
  ctrl: 'ctrl', control: 'control', alt: 'alt', option: 'option', shift: 'shift',
  fn: 'fn', globe: 'fn',
  super_l: 'super_l', super_r: 'super_r', meta_l: 'meta_l', meta_r: 'meta_r',
  control_l: 'control_l', control_r: 'control_r', alt_l: 'alt_l', alt_r: 'alt_r', shift_l: 'shift_l', shift_r: 'shift_r',
};
const aliases: Record<string, string> = {
  page_up: 'pageup', prior: 'pageup', page_down: 'pagedown', next: 'pagedown',
  arrowleft: 'left', arrowright: 'right', arrowup: 'up', arrowdown: 'down',
  kp_home: 'home', kp_end: 'end', kp_left: 'left', kp_right: 'right',
  kp_up: 'up', kp_down: 'down', kp_prior: 'pageup', kp_next: 'pagedown',
  kp_page_up: 'pageup', kp_page_down: 'pagedown', kp_delete: 'delete', kp_space: 'space', kp_tab: 'tab',
  kp_f1: 'f1', kp_f2: 'f2', kp_f3: 'f3', kp_f4: 'f4',
  exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&',
  apostrophe: "'", quoteright: "'", parenleft: '(', parenright: ')', asterisk: '*', plus: 'plus',
  comma: ',', minus: '-', period: '.', slash: '/', colon: ':', semicolon: ';', less: '<', equal: '=',
  greater: '>', question: '?', at: '@', bracketleft: '[', backslash: '\\', bracketright: ']',
  asciicircum: '^', underscore: '_', grave: '`', quoteleft: '`', braceleft: '{', bar: '|', braceright: '}', asciitilde: '~',
};

/** Normalize the documented keysym names before either platform receives input. */
export function normalizeKeyChord(specification: string): string {
  const parts = specification.split('+').map(part => part.trim());
  let key = parts.pop()!;
  if (key === '' && parts.at(-1) === '') { parts.pop(); key = 'plus'; }
  const normalized = parts.map(part => modifiers[part.toLowerCase()]);
  if (normalized.some(part => part === undefined)) throw new Error('Unsupported Computer Use key combination');
  if (/^[A-Z]$/.test(key) && !normalized.some(part => part === 'shift' || part === 'shift_l' || part === 'shift_r')) normalized.push('shift');
  const lower = key.toLowerCase();
  const final = modifiers[lower] ?? aliases[lower] ?? lower.replace(/^kp(?=[0-9]$)/, 'kp_');
  if (!modifiers[final] && final !== 'plus' && !/^[\x21-\x7e]$/.test(final)
    && !/^(?:space|return|enter|tab|escape|esc|backspace|delete|forwarddelete|home|end|pageup|pagedown|left|right|up|down|clear|help|caps_lock|f(?:[1-9]|1[0-9]|20)|kp_(?:[0-9]|enter|equal|multiply|add|subtract|decimal|divide))$/.test(final)) {
    throw new Error('Unsupported Computer Use key combination');
  }
  return [...new Set(normalized), final].join('+');
}

const CANONICAL_MODIFIER_GROUP: Record<string, 'super' | 'ctrl' | 'alt' | 'shift'> = {
  super: 'super', meta: 'super', cmd: 'super', command: 'super', controlormeta: 'super',
  super_l: 'super', super_r: 'super', meta_l: 'super', meta_r: 'super',
  ctrl: 'ctrl', control: 'ctrl', control_l: 'ctrl', control_r: 'ctrl',
  alt: 'alt', option: 'alt', alt_l: 'alt', alt_r: 'alt',
  shift: 'shift', shift_l: 'shift', shift_r: 'shift',
};

const SYMBOLIC_HOTKEY_DESCRIPTIONS: Record<string, string> = {
  'super+space': 'Spotlight search',
  'alt+super+space': 'Finder search window',
  'ctrl+space': 'Input source switcher',
  'alt+ctrl+space': 'Next input source switcher',
  'super+tab': 'Application switcher',
  'shift+super+tab': 'Reverse application switcher',
  'ctrl+super+q': 'Lock screen',
  'alt+super+escape': 'Force Quit Applications',
  'ctrl+up': 'Mission Control',
  'ctrl+down': 'Application windows overview',
  'ctrl+left': 'Move left a Space',
  'ctrl+right': 'Move right a Space',
  'shift+super+3': 'System screenshot',
  'shift+super+4': 'System selection screenshot',
  'shift+super+5': 'System screenshot and recording toolbar',
  'ctrl+shift+super+3': 'System screenshot to clipboard',
  'ctrl+shift+super+4': 'System selection screenshot to clipboard',
};

/**
 * Identify system-global symbolic hotkey chords that trigger OS-level overlays,
 * input-source switching, screen locking, or workspace switching.
 */
export function isSymbolicHotkeyChord(normalizedKey: string): { symbolic: boolean; description?: string } {
  const parts = normalizedKey.split('+').map(part => part.trim().toLowerCase()).filter(Boolean);
  if (parts.length < 2) return { symbolic: false };
  let mainKey = parts.pop()!;
  if (mainKey === 'esc') mainKey = 'escape';
  const mods = new Set<'super' | 'ctrl' | 'alt' | 'shift'>();
  for (const part of parts) {
    const group = CANONICAL_MODIFIER_GROUP[part];
    if (!group) return { symbolic: false };
    mods.add(group);
  }
  const canonical = [...[...mods].sort(), mainKey].join('+');
  const description = SYMBOLIC_HOTKEY_DESCRIPTIONS[canonical];
  return description ? { symbolic: true, description } : { symbolic: false };
}

export interface MacosSymbolicHotkeyEntry {
  id: number;
  name: string;
  description: string;
}

/**
 * Complete 34-entry macOS CGS Symbolic HotKey catalog exposed to Screen Companion
 * via `desktop_press_key("symbolic:<name>")` when symbolic hotkeys are enabled.
 */
export const MACOS_SYMBOLIC_HOTKEYS: readonly MacosSymbolicHotkeyEntry[] = [
  { id: 7, name: 'focus_menu_bar', description: 'Move focus to the menu bar' },
  { id: 8, name: 'focus_dock', description: 'Move focus to the Dock' },
  { id: 9, name: 'focus_active_window', description: 'Move focus to active or next window' },
  { id: 10, name: 'focus_toolbar', description: 'Move focus to the window toolbar' },
  { id: 11, name: 'focus_floating_window', description: 'Move focus to the floating window' },
  { id: 12, name: 'keyboard_access', description: 'Turn keyboard access on or off' },
  { id: 15, name: 'zoom_toggle', description: 'Turn screen zoom on or off' },
  { id: 17, name: 'zoom_in', description: 'Zoom in screen' },
  { id: 19, name: 'zoom_out', description: 'Zoom out screen' },
  { id: 21, name: 'invert_colors', description: 'Invert display colors' },
  { id: 25, name: 'contrast_increase', description: 'Increase display contrast' },
  { id: 26, name: 'contrast_decrease', description: 'Decrease display contrast' },
  { id: 27, name: 'focus_next_window', description: 'Move focus to next window in active app' },
  { id: 28, name: 'screenshot_full', description: 'Save picture of screen as a file' },
  { id: 29, name: 'screenshot_full_clipboard', description: 'Copy picture of screen to clipboard' },
  { id: 30, name: 'screenshot_selection', description: 'Save picture of selected area as a file' },
  { id: 31, name: 'screenshot_selection_clipboard', description: 'Copy picture of selected area to clipboard' },
  { id: 32, name: 'mission_control', description: 'Open Mission Control' },
  { id: 33, name: 'app_windows', description: 'Show all windows of the active application' },
  { id: 36, name: 'show_desktop', description: 'Reveal Desktop' },
  { id: 52, name: 'dock_autohide', description: 'Toggle Dock hiding' },
  { id: 57, name: 'focus_status_menus', description: 'Move focus to status menus' },
  { id: 59, name: 'voiceover_toggle', description: 'Turn VoiceOver on or off' },
  { id: 60, name: 'input_source_previous', description: 'Select the previous input source' },
  { id: 61, name: 'input_source_next', description: 'Select the next input source' },
  { id: 64, name: 'spotlight', description: 'Show Spotlight search' },
  { id: 65, name: 'finder_search', description: 'Show Finder search window' },
  { id: 79, name: 'space_left', description: 'Move left a Space' },
  { id: 81, name: 'space_right', description: 'Move right a Space' },
  { id: 118, name: 'desktop_1', description: 'Switch to Desktop 1' },
  { id: 119, name: 'desktop_2', description: 'Switch to Desktop 2' },
  { id: 160, name: 'launchpad', description: 'Show Launchpad' },
  { id: 163, name: 'notification_center', description: 'Show Notification Center' },
  { id: 184, name: 'screenshot_options', description: 'Show screenshot and recording options' },
] as const;

export function formatSymbolicHotkeysPromptLine(): string {
  return MACOS_SYMBOLIC_HOTKEYS.map(entry => `\`symbolic:${entry.name}\` (#${entry.id})`).join(', ');
}

/**
 * Split literal text into chunks for Unicode keyboard posting while keeping
 * surrogate pairs intact and preventing consecutive-space runs from being
 * broken into isolated single spaces that trigger macOS double-space period
 * substitution.
 */
export function segmentTextForPeriodGuard(text: string, maxChunkUnits = 20): string[] {
  const limit = Math.max(2, Math.floor(maxChunkUnits));
  if (!text) return [];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + limit);
    if (end < text.length) {
      // Never split a UTF-16 surrogate pair.
      const prevCode = text.charCodeAt(end - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff && end > offset + 1) end -= 1;
      // Avoid splitting a trailing run of consecutive spaces across chunks.
      // If the entire chunk is spaces (run length > limit), keep the full chunk
      // intact instead of degenerating to single-space events.
      if (text[end - 1] === ' ' && text[end] === ' ') {
        let back = end;
        while (back > offset && text[back - 1] === ' ') {
          back -= 1;
        }
        if (back > offset) {
          end = back;
        }
      }
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}
