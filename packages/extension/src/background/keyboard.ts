/** US keyboard layout and key events for the debugger protocol. */
import { send } from './debugger';
import { ToolError } from './errors';

interface Key {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

const NAMED: Record<string, Key> = Object.fromEntries(
  (
    [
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
      ...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 112 + i] as [string, number]),
    ] as [string, number, string?][]
  ).map(([key, keyCode, text]) => [key, { key, code: key, keyCode, text }]),
);
Object.assign(NAMED, {
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 },
  Control: { key: 'Control', code: 'ControlLeft', keyCode: 17 },
  Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18 },
  Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91 },
});

const ALIASES: Record<string, string> = {
  return: 'Enter',
  esc: 'Escape',
  del: 'Delete',
  ctrl: 'Control',
  cmd: 'Meta',
  command: 'Meta',
  option: 'Alt',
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
 * @param name Key name such as `Enter`, or one character.
 * @returns Key definition, or undefined for characters outside the US layout.
 */
export function findKey(name: string): (Key & { shift?: boolean }) | undefined {
  const alias = ALIASES[name.toLowerCase()];
  const named =
    NAMED[alias ?? name] ??
    Object.values(NAMED).find((k) => k.key.toLowerCase() === name.toLowerCase());
  if (named && name.length > 1) return named;
  if (alias && NAMED[alias]) return NAMED[alias];
  if (/^[a-z]$/i.test(name)) {
    const upper = name.toUpperCase();
    return {
      key: name,
      code: `Key${upper}`,
      keyCode: upper.charCodeAt(0),
      text: name,
      shift: name === upper,
    };
  }
  const symbol = SYMBOLS.find(([plain, shifted]) => plain === name || shifted === name);
  if (symbol)
    return {
      key: name,
      code: symbol[2],
      keyCode: symbol[3],
      text: name,
      shift: symbol[1] === name,
    };
  if (/^Key[A-Z]$|^Digit\d$/.test(name)) return findKey(name.at(-1)!.toLowerCase());
  return undefined;
}

/**
 * Split a chord like `Control+Shift+K`.
 * @param chord Key names joined with `+`; `ControlOrMeta` picks the platform's shortcut key.
 * @returns Modifier names and the main key.
 */
export function parseChord(chord: string): { modifiers: string[]; key: Key & { shift?: boolean } } {
  const parts = chord === '+' ? ['+'] : chord.split(/\+(?!$)/).map((part) => part.trim());
  const names = parts.map((part) =>
    part === 'ControlOrMeta' ? (isMac ? 'Meta' : 'Control') : part,
  );
  const key = findKey(names.at(-1)!);
  if (!key)
    throw new ToolError(`Unknown key "${names.at(-1)}". Use pressSequentially or fill for text.`);
  const modifiers = names.slice(0, -1).map((name) => {
    const modifier = findKey(name)?.key;
    if (!modifier || !(modifier in MODIFIERS))
      throw new ToolError(`Unknown modifier "${name}" in "${chord}"`);
    return modifier;
  });
  return { modifiers, key };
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
 * What a key produces while Shift is held.
 * @param key Key as named by the script.
 * @returns The key with its shifted character; keys without one stay as they are.
 */
function withShift(key: Key): Key {
  const { text } = key;
  if (!text || text.length !== 1) return key;
  const other = SYMBOLS.find(([plain]) => plain === text)?.[1] ?? text.toUpperCase();
  return { ...key, key: other, text: other };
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
  const mask = heldMask(tabId) | (MODIFIERS[found.key] ?? 0) | (found.shift ? MODIFIERS.Shift : 0);
  const key = mask & MODIFIERS.Shift ? withShift(found) : found;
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
  const { modifiers, key: named } = parseChord(chord);
  const base = heldMask(tabId);
  const mask = base | modifierMask(modifiers) | (named.shift ? MODIFIERS.Shift : 0);
  const key = base & MODIFIERS.Shift ? withShift(named) : named;
  const typesText = key.text !== undefined && !(mask & ~MODIFIERS.Shift);
  const command = isMac
    ? MAC_COMMANDS[
        [...modifiers]
          .sort((a) => (a === 'Shift' ? -1 : 0))
          .concat(key.key.toLowerCase().length === 1 ? key.key.toLowerCase() : key.key)
          .join('+')
      ]
    : undefined;
  const held = modifiers.map((name) => NAMED[name]);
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
 * Type text key by key. Characters outside the US layout are inserted as text.
 * @param tabId Target tab.
 * @param text Text to type.
 * @param pause Called between keys, for a typing delay.
 */
export async function typeText(
  tabId: number,
  text: string,
  pause?: () => Promise<void>,
): Promise<void> {
  for (const char of text) {
    const name = char === '\n' ? 'Enter' : char === '\t' ? 'Tab' : char;
    if (findKey(name)) await pressKey(tabId, name === '+' ? '+' : name);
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
