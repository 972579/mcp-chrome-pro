/** US keyboard layout and key events for the debugger protocol. */
import { send } from './debugger';
import { ToolError } from './errors';

interface Key {
  key: string;
  code: string;
  keyCode: number;
  /** What the key types; keys without it type nothing. */
  text?: string;
  /** Character it types instead while Shift is down. */
  shifted?: string;
  /** The key was named by a character that needs Shift, such as `A` or `!`. */
  shift?: boolean;
  /** Where it is when there are several of a kind: 1 left, 2 right, 3 number pad. */
  location?: number;
}

const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const NUMBER_PAD = 3;

/** Keys whose name, code and reported key are the same, as [name, keyCode, text]. */
const PLAIN: [string, number, string?][] = [
  ['Enter', 13, '\r'],
  ['Tab', 9],
  ['Escape', 27],
  ['Backspace', 8],
  ['Delete', 46],
  ['Insert', 45],
  ['ArrowLeft', 37],
  ['ArrowUp', 38],
  ['ArrowRight', 39],
  ['ArrowDown', 40],
  ['Home', 36],
  ['End', 35],
  ['PageUp', 33],
  ['PageDown', 34],
  ['ContextMenu', 93],
  ['CapsLock', 20],
  ['NumLock', 144],
  ['ScrollLock', 145],
  ['Pause', 19],
  ['PrintScreen', 44],
  ['AltGraph', 225],
  ['AudioVolumeMute', 173],
  ['AudioVolumeDown', 174],
  ['AudioVolumeUp', 175],
  ['MediaTrackNext', 176],
  ['MediaTrackPrevious', 177],
  ['MediaPlayPause', 179],
  ...Array.from({ length: 12 }, (_, i): [string, number] => [`F${i + 1}`, 112 + i]),
];

/** Modifier keys as [name, keyCode on the left, keyCode on the right]. */
const SIDES: [string, number, number][] = [
  ['Shift', 16, 16],
  ['Control', 17, 17],
  ['Alt', 18, 18],
  ['Meta', 91, 92],
];

/**
 * Keys of the number pad as [name, character, keyCode]. They type digits, as with Num Lock on and
 * always on a Mac. Playwright has them move the caret instead, which nobody means by `Numpad5`.
 */
const NUMPAD: [string, string, number][] = [
  ['NumpadDivide', '/', 111],
  ['NumpadMultiply', '*', 106],
  ['NumpadSubtract', '-', 109],
  ['NumpadAdd', '+', 107],
  ['NumpadDecimal', '.', 110],
  ...Array.from({ length: 10 }, (_, i): [string, string, number] => [
    `Numpad${i}`,
    String(i),
    96 + i,
  ]),
];

/** Other names for keys. */
const ALIASES: Record<string, string> = {
  shift: 'ShiftLeft',
  control: 'ControlLeft',
  alt: 'AltLeft',
  meta: 'MetaLeft',
  return: 'Enter',
  esc: 'Escape',
  del: 'Delete',
  ctrl: 'ControlLeft',
  cmd: 'MetaLeft',
  command: 'MetaLeft',
  option: 'AltLeft',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  spacebar: 'Space',
  ' ': 'Space',
};

/** Symbols as [unshifted, shifted, code, keyCode]. */
const SYMBOLS: [string, string, string, number][] = [
  ['1', '!', 'Digit1', 49],
  ['2', '@', 'Digit2', 50],
  ['3', '#', 'Digit3', 51],
  ['4', '$', 'Digit4', 52],
  ['5', '%', 'Digit5', 53],
  ['6', '^', 'Digit6', 54],
  ['7', '&', 'Digit7', 55],
  ['8', '*', 'Digit8', 56],
  ['9', '(', 'Digit9', 57],
  ['0', ')', 'Digit0', 48],
  ['-', '_', 'Minus', 189],
  ['=', '+', 'Equal', 187],
  ['[', '{', 'BracketLeft', 219],
  [']', '}', 'BracketRight', 221],
  ['\\', '|', 'Backslash', 220],
  [';', ':', 'Semicolon', 186],
  ["'", '"', 'Quote', 222],
  [',', '<', 'Comma', 188],
  ['.', '>', 'Period', 190],
  ['/', '?', 'Slash', 191],
  ['`', '~', 'Backquote', 192],
];

/** Keys that have a name, by that name in lower case. */
const NAMED = new Map<string, Key>(
  [
    ...PLAIN.map(([key, keyCode, text]): Key => ({ key, code: key, keyCode, text })),
    ...SIDES.flatMap(([key, left, right]): Key[] => [
      { key, code: `${key}Left`, keyCode: left, location: 1 },
      { key, code: `${key}Right`, keyCode: right, location: 2 },
    ]),
    ...NUMPAD.map(([code, text, keyCode]): Key => ({
      key: text,
      code,
      keyCode,
      text,
      location: NUMBER_PAD,
    })),
    { key: 'Enter', code: 'NumpadEnter', keyCode: 13, text: '\r', location: NUMBER_PAD },
    { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
    ...SYMBOLS.map(([text, shifted, code, keyCode]): Key => ({
      key: text,
      code,
      keyCode,
      text,
      shifted,
    })),
  ].map((key) => [key.code.toLowerCase(), key]),
);
for (const [alias, code] of Object.entries(ALIASES))
  NAMED.set(alias, NAMED.get(code.toLowerCase())!);

/** macOS turns these shortcuts into editing commands; the protocol needs them spelled out. */
const MAC_COMMANDS: Record<string, string> = {
  'Meta+a': 'selectAll',
  'Meta+c': 'copy',
  'Meta+x': 'cut',
  'Meta+v': 'paste',
  'Meta+z': 'undo',
  'Shift+Meta+z': 'redo',
  'Meta+ArrowLeft': 'moveToBeginningOfLine',
  'Meta+ArrowRight': 'moveToEndOfLine',
  'Meta+ArrowUp': 'moveToBeginningOfDocument',
  'Meta+ArrowDown': 'moveToEndOfDocument',
  'Meta+Backspace': 'deleteToBeginningOfLine',
  'Alt+Backspace': 'deleteWordBackward',
};

/** Whether the worker runs on macOS. */
export const isMac = /mac/i.test(navigator.userAgent);

/**
 * Look up a key by name or character.
 * @param name Key name such as `Enter`, code such as `KeyA` or `Minus`, or one character. Upper and
 *   lower case only matter for characters.
 * @returns Key definition, or undefined for characters outside the US layout.
 */
export function findKey(name: string): Key | undefined {
  const named = NAMED.get(name.toLowerCase());
  if (named) return named;
  const letter = /^(?:Key[A-Z]|[a-z])$/i.test(name) ? name.at(-1)! : undefined;
  if (letter) {
    const upper = letter.toUpperCase();
    // `KeyA` names the key, which types a small letter, and `A` the character.
    const shift = name === upper;
    const text = shift ? upper : letter.toLowerCase();
    return {
      key: text,
      code: `Key${upper}`,
      keyCode: upper.charCodeAt(0),
      text,
      shifted: upper,
      shift,
    };
  }
  const symbol = SYMBOLS.find(([plain, shifted]) => plain === name || shifted === name);
  if (!symbol) return undefined;
  const [, shifted, code, keyCode] = symbol;
  return { key: name, code, keyCode, text: name, shifted, shift: name === shifted };
}

/**
 * Split a chord like `Control+Shift+K`.
 * @param chord Key names joined with `+`; `ControlOrMeta` picks the platform's shortcut key. Spaces
 *   around the names are ignored, unless a space is the name.
 * @returns Modifier names, the keys they stand for, and the main key. Throws for unknown names.
 */
export function parseChord(chord: string): { modifiers: string[]; held: Key[]; key: Key } {
  const parts = chord === '+' ? ['+'] : chord.split(/\+(?!$)/).map((part) => part.trim() || part);
  const names = parts.map((part) =>
    part === 'ControlOrMeta' ? (isMac ? 'Meta' : 'Control') : part,
  );
  const key = findKey(names.at(-1)!);
  if (!key)
    throw new ToolError(`Unknown key "${names.at(-1)}". Use pressSequentially or fill for text.`);
  const held = names.slice(0, -1).map((name) => {
    const modifier = findKey(name);
    if (!modifier || !(modifier.key in MODIFIERS))
      throw new ToolError(`Unknown modifier "${name}" in "${chord}"`);
    return modifier;
  });
  return { modifiers: held.map((modifier) => modifier.key), held, key };
}

/**
 * Bit mask the protocol uses for modifier keys.
 * @param names Modifier names; `ControlOrMeta` is accepted.
 */
export function modifierMask(names: string[] = []): number {
  return names.reduce(
    (mask, name) =>
      mask | (MODIFIERS[name === 'ControlOrMeta' ? (isMac ? 'Meta' : 'Control') : name] ?? 0),
    0,
  );
}

/** Keys that scripts hold down with `keyboard.down`, by tab. */
const heldKeys = new Map<number, Key[]>();
chrome.tabs.onRemoved.addListener((tabId) => heldKeys.delete(tabId));

/**
 * Modifiers a script holds down in a tab. They apply to its clicks and keys as well.
 * @param tabId Target tab.
 * @returns Bit mask of the protocol.
 */
export function heldMask(tabId: number): number {
  return (heldKeys.get(tabId) ?? []).reduce((mask, { key }) => mask | (MODIFIERS[key] ?? 0), 0);
}

/**
 * Combine a key with the modifiers that are down. Shift changes what it types. A character that
 * needs Shift brings it along when it is typed, but in a shortcut it only names the key: as in
 * Playwright, `Control+S` is not `Control+Shift+S`.
 * @param key Key as named by the script.
 * @param mask Bit mask of the modifiers that are down.
 * @returns The key with the character it produces now, and the mask to send with it.
 */
function withModifiers(key: Key, mask: number): { key: Key; mask: number } {
  if (!(mask & MODIFIERS.Shift)) return { key, mask: key.shift && !mask ? MODIFIERS.Shift : mask };
  const { shifted } = key;
  return { key: shifted ? { ...key, key: shifted, text: shifted } : key, mask };
}

/**
 * Send one key event.
 * @param tabId Target tab.
 * @param type `keyDown` for keys that type something, `rawKeyDown` for others, or `keyUp`.
 * @param key Key definition.
 * @param modifiers Bit mask of the modifiers that are down.
 * @param extra More protocol parameters.
 */
function sendKey(
  tabId: number,
  type: string,
  key: Key,
  modifiers: number,
  extra: object = {},
): Promise<unknown> {
  return send(tabId, 'Input.dispatchKeyEvent', {
    type,
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    location: key.location ?? 0,
    isKeypad: key.location === NUMBER_PAD,
    modifiers,
    ...extra,
  });
}

/**
 * Press a key and keep it down until `keyUp` or the end of the script.
 * @param tabId Target tab.
 * @param name One key, not a chord.
 */
export async function keyDown(tabId: number, name: string): Promise<void> {
  const { key: found } = parseChord(name);
  const { key, mask } = withModifiers(found, heldMask(tabId) | (MODIFIERS[found.key] ?? 0));
  const held = heldKeys.get(tabId) ?? [];
  if (!held.some(({ code }) => code === key.code)) heldKeys.set(tabId, [...held, key]);
  const typesText = key.text !== undefined && !(mask & ~MODIFIERS.Shift);
  const text = typesText ? { text: key.text, unmodifiedText: key.text } : {};
  await sendKey(tabId, typesText ? 'keyDown' : 'rawKeyDown', key, mask, text);
}

/**
 * Release a key.
 * @param tabId Target tab.
 * @param name One key, not a chord.
 */
export async function keyUp(tabId: number, name: string): Promise<void> {
  const { key } = parseChord(name);
  const held = (heldKeys.get(tabId) ?? []).filter(({ code }) => code !== key.code);
  heldKeys.set(tabId, held);
  await sendKey(tabId, 'keyUp', key, heldMask(tabId));
}

/**
 * Release everything a script still holds down, so that the user does not find Shift stuck.
 * @param tabId Target tab.
 */
export async function releaseKeys(tabId: number): Promise<void> {
  const held = heldKeys.get(tabId) ?? [];
  heldKeys.delete(tabId);
  await Promise.all(held.map((key) => sendKey(tabId, 'keyUp', key, 0))).catch(() => undefined);
}

/**
 * Press and release a key or chord with real input events. Modifiers the script holds down count
 * as a part of the chord.
 * @param tabId Target tab.
 * @param chord Key or chord.
 */
export async function pressKey(tabId: number, chord: string): Promise<void> {
  const { modifiers, held, key: named } = parseChord(chord);
  const base = heldMask(tabId);
  const { key, mask } = withModifiers(named, base | modifierMask(modifiers));
  const typesText = key.text !== undefined && !(mask & ~MODIFIERS.Shift);
  const command = isMac
    ? MAC_COMMANDS[
        [...modifiers]
          .sort((a) => (a === 'Shift' ? -1 : 0))
          .concat(key.key.toLowerCase().length === 1 ? key.key.toLowerCase() : key.key)
          .join('+')
      ]
    : undefined;
  const event = (type: string, k: Key, m: number, extra?: object) =>
    sendKey(tabId, type, k, base | m, extra);
  // Sent without waiting in between; the protocol keeps their order.
  await Promise.all([
    ...held.map((k, i) => event('rawKeyDown', k, modifierMask(modifiers.slice(0, i + 1)))),
    event(typesText ? 'keyDown' : 'rawKeyDown', key, mask, {
      ...(typesText ? { text: key.text, unmodifiedText: key.text } : {}),
      ...(command ? { commands: [command] } : {}),
    }),
    event('keyUp', key, mask),
    ...held.map((k, i) => event('keyUp', k, modifierMask(modifiers.slice(0, held.length - 1 - i)))),
  ]);
}

/**
 * Type text key by key. Characters outside the US layout are inserted as text. So are tabs: the key
 * would move the focus, and the rest of the text would end up in another field.
 * @param tabId Target tab.
 * @param text Text to type.
 * @param pause Called after every key, for a typing delay. Typing ends when it rejects.
 */
export async function typeText(
  tabId: number,
  text: string,
  pause?: () => Promise<void>,
): Promise<void> {
  for (const char of text) {
    const name = char === '\n' ? 'Enter' : char;
    if (findKey(name)) await pressKey(tabId, name);
    else await insertText(tabId, char);
    await pause?.();
  }
}

/**
 * Insert text at the caret in one step, like an input method does.
 * @param tabId Target tab.
 * @param text Text to insert.
 */
export async function insertText(tabId: number, text: string): Promise<void> {
  await send(tabId, 'Input.insertText', { text });
}
