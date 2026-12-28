const modifiers: Record<string, string> = {
  super: 'super', meta: 'meta', cmd: 'cmd', command: 'command', controlormeta: 'controlormeta',
  ctrl: 'ctrl', control: 'control', alt: 'alt', option: 'option', shift: 'shift',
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
