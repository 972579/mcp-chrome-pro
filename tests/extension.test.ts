import { afterEach, describe, expect, it, vi } from 'vitest';
import { optionToSelect } from '../packages/extension/src/background/actions';
import { untilAborted, within } from '../packages/extension/src/background/clock';
import { parseRef } from '../packages/extension/src/background/engine-client';
import { forgetHints } from '../packages/extension/src/background/hints';
import { findKey, modifierMask, parseChord } from '../packages/extension/src/background/keyboard';
import { requestExpression } from '../packages/extension/src/background/network';
import {
  describeUnread,
  measuresPage,
  noteUnread,
  textToEnter,
} from '../packages/extension/src/background/page-api';
import { isPrivateUrl } from '../packages/extension/src/background/private-pages';
import {
  isSecretName,
  redactBody,
  redactHeaders,
  redactUrl,
} from '../packages/extension/src/background/redact';
import { restoreHidden } from '../packages/extension/src/background/routes';
import {
  divideArea,
  MAX_IMAGE_SIDE,
  MAX_PARTS,
} from '../packages/extension/src/background/screenshot';
import { compactSnapshot, limitSnapshot } from '../packages/extension/src/background/snapshot';
import {
  diffSnapshots,
  FORGET_MS,
  shortenRepeated,
} from '../packages/extension/src/background/snapshot-diff';
import { findTab, matchTab, parseUrl } from '../packages/extension/src/background/tabs';
import { globToRegex, urlMatcher } from '../packages/extension/src/url-pattern';

describe('parseUrl', () => {
  it.each([
    ['https://a.com/x', 'https://a.com/x'],
    ['a.com/x', 'https://a.com/x'],
    ['localhost:3000/app', 'http://localhost:3000/app'],
    ['127.0.0.1:8080', 'http://127.0.0.1:8080/'],
    ['192.168.1.5/admin', 'http://192.168.1.5/admin'],
    ['intranet:8443/x', 'https://intranet:8443/x'],
    ['about:blank', 'about:blank'],
  ])('%s', (input, expected) => expect(parseUrl(input).href).toBe(expected));

  it('rejects text that is not an address', () =>
    expect(() => parseUrl('not a url')).toThrow('Not a valid URL'));

  it.each([
    'file:///etc/passwd',
    'FILE:///etc/passwd',
    ' file:/etc/passwd',
    'file://server/share',
    'view-source:file:///etc/passwd',
    'chrome-extension://ddkfbdheopficbcmkicindphjpglodnh/popup.html',
    'blob:chrome-extension://ddkfbdheopficbcmkicindphjpglodnh/1',
  ])('refuses %s', (input) => expect(() => parseUrl(input)).toThrow('cannot be opened or read'));

  it('allows web pages that only mention such addresses', () => {
    for (const url of ['https://a.com/file:/x', 'https://a.com/?u=file:///x', 'about:blank', ''])
      expect(isPrivateUrl(url), url).toBe(false);
    expect(isPrivateUrl(undefined)).toBe(false);
  });
});

describe('matchTab', () => {
  const tabs = [
    { id: 1, url: 'https://a.com/orders?id=1', lastAccessed: 5 },
    { id: 2, url: 'https://a.com/orders?id=2', lastAccessed: 9 },
    { id: 3, url: 'https://a.com/', lastAccessed: 99 },
    { id: 4, url: 'chrome://settings', lastAccessed: 100 },
    { id: 5 },
  ];
  const match = (url: string) => {
    const found = matchTab(tabs, new URL(url));
    return found && [found.tab.id, found.exact];
  };

  it('prefers the exact address', () =>
    expect(match('https://a.com/orders?id=1')).toEqual([1, true]));
  it('falls back to the most recent tab with the same page', () =>
    expect(match('https://a.com/orders?id=3')).toEqual([2, false]));
  it('ignores a trailing slash', () =>
    expect(match('https://a.com/orders/?id=1')).toEqual([1, true]));
  it('does not take another page or site', () => {
    expect(match('https://a.com/users')).toBeUndefined();
    expect(match('http://a.com/orders?id=1')).toBeUndefined();
    expect(match('https://a.com:8443/')).toBeUndefined();
  });
});

describe('apps that route with the fragment', () => {
  const tabs = [
    { id: 1, url: 'http://sql.example/#/execute-sql', lastAccessed: 9 },
    { id: 2, url: 'http://sql.example/#/log?day=1', lastAccessed: 5 },
    { id: 3, url: 'http://docs.example/guide#install', lastAccessed: 1 },
  ];
  const match = (url: string) => {
    const found = matchTab(tabs, new URL(url));
    return found && [found.tab.id, found.exact];
  };
  it('treats every route as its own page', () => {
    expect(match('http://sql.example/#/execute-sql')).toEqual([1, true]);
    expect(match('http://sql.example/#/users')).toBeUndefined();
    expect(match('http://sql.example/')).toBeUndefined();
  });
  it('still shares a tab for another query of a route and for plain anchors', () => {
    expect(match('http://sql.example/#/log?day=2')).toEqual([2, false]);
    expect(match('http://docs.example/guide#usage')).toEqual([3, false]);
  });
});

describe('findTab', () => {
  const tabs = [
    { id: 1, url: 'https://a.com/', title: 'Orders' },
    { id: 2, url: 'https://b.com/', title: 'Orders old', active: true },
    { id: 3, url: 'https://c.com/', title: 'Mail' },
  ];
  it('matches title or address', () => expect(findTab(tabs, 'mail').id).toBe(3));
  it('takes a tab of another client only when nothing else matches', () => {
    const inUse = (id: number) => (tab: { id: number }) => tab.id === id;
    expect(findTab(tabs, 'orders', inUse(2)).id).toBe(1);
    expect(findTab(tabs, 'mail', inUse(3)).id).toBe(3);
  });
  it('prefers the active tab among several', () => expect(findTab(tabs, 'orders').id).toBe(2));
  it('reports ambiguity and misses', () => {
    expect(() => findTab([tabs[0], { ...tabs[1], active: false }], 'orders')).toThrow(
      /matches 2 tabs[\s\S]*1: Orders/,
    );
    expect(() => findTab(tabs, 'nothing')).toThrow('No open tab matches');
  });
});

describe('keyboard', () => {
  it('parses chords', () => {
    expect(parseChord('Control+Shift+K')).toMatchObject({
      modifiers: ['Control', 'Shift'],
      key: { code: 'KeyK' },
    });
    expect(parseChord('+').key.code).toBe('Equal');
    expect(parseChord('Control++')).toMatchObject({ modifiers: ['Control'], key: { key: '+' } });
    expect(parseChord('esc').key.key).toBe('Escape');
  });
  it('takes a space for a key, but ignores spaces around names', () => {
    for (const chord of [' ', 'Space', 'Control+ ', 'Control + Space'])
      expect(parseChord(chord).key, chord).toMatchObject({ key: ' ', code: 'Space' });
    expect(parseChord('Control + a')).toMatchObject({ modifiers: ['Control'], key: { key: 'a' } });
    expect(() => parseChord('')).toThrow('Unknown key');
  });
  it.each([
    ['Minus', '-', 189],
    ['Slash', '/', 191],
    ['Digit1', '1', 49],
    ['KeyA', 'a', 65],
    ['Numpad5', '5', 101],
    ['NumpadAdd', '+', 107],
    ['NumpadEnter', 'Enter', 13],
    ['ShiftRight', 'Shift', 16],
    ['MetaRight', 'Meta', 92],
    ['CapsLock', 'CapsLock', 20],
    ['PrintScreen', 'PrintScreen', 44],
    ['F12', 'F12', 123],
  ])('knows the key %s', (code, key, keyCode) =>
    expect(findKey(code)).toMatchObject({ key, code, keyCode }),
  );
  it('tells sides and the number pad apart', () => {
    const { held } = parseChord('ShiftRight+Control+a');
    expect(held.map(({ code, location }) => [code, location])).toEqual([
      ['ShiftRight', 2],
      ['ControlLeft', 1],
    ]);
    expect(findKey('Numpad1')?.location).toBe(3);
    expect(findKey('1')?.location).toBeUndefined();
  });
  it('explains unknown keys', () => {
    expect(() => parseChord('Hello')).toThrow('Unknown key');
    expect(() => parseChord('Foo+a')).toThrow('Unknown modifier');
  });
  it('knows shifted characters and rejects others', () => {
    expect(findKey('A')).toMatchObject({ code: 'KeyA', shift: true });
    expect(findKey('!')).toMatchObject({ code: 'Digit1', shift: true });
    expect(findKey('中')).toBeUndefined();
  });
  it('combines modifiers', () => expect(modifierMask(['Alt', 'Shift'])).toBe(9));
});

describe('optionToSelect', () => {
  it('takes texts and objects with known fields', () => {
    expect(optionToSelect('b')).toEqual({ valueOrLabel: 'b' });
    expect(optionToSelect('')).toEqual({ valueOrLabel: '' });
    expect(optionToSelect({ index: 0 })).toEqual({ index: 0 });
    expect(optionToSelect({ label: 'B', value: undefined })).toEqual({ label: 'B' });
  });
  it('refuses what the engine would take for any option', () => {
    for (const option of [3, { lable: 'B' }, { label: 'B', nth: 1 }, {}, { value: 2 }, null, ['b']])
      expect(() => optionToSelect(option), JSON.stringify(option)).toThrow(
        'selectOption cannot use',
      );
    expect(() => optionToSelect(3)).toThrow('Give "3" or {index: 3}');
  });
});

describe('measuresPage', () => {
  it.each([
    '() => document.querySelector("a").getBoundingClientRect().top',
    '(e) => e.getClientRects()[0]',
    '() => innerHeight',
    '(e) => e.offsetHeight > 100',
    '() => window.scrollTo(0, 0)',
    '() => document.elementFromPoint(5, 5).id',
    '(e) => getComputedStyle(e).height',
  ])('waits for the page to stand still before %s', (source) => {
    expect(measuresPage(source)).toBe(true);
  });

  it.each([
    '() => document.title',
    '() => [...document.querySelectorAll("tr")].filter((e) => e.offsetWidth).map((e) => e.innerText)',
    '(e) => e.offsetParent !== null',
    '(e) => e.getClientRects().length > 0',
    '(e) => getComputedStyle(e).display !== "none"',
    '() => fetch("/api").then((r) => r.json())',
  ])('does not wait before %s', (source) => {
    expect(measuresPage(source)).toBe(false);
  });
});

it('enters texts and numbers, but never a missing value', () => {
  expect(['a', '', 0, 42].map((value) => textToEnter(value, 'fill'))).toEqual(['a', '', '0', '42']);
  for (const value of [undefined, null])
    expect(() => textToEnter(value, 'fill')).toThrow('fill got undefined or null');
});

it('recognizes snapshot refs only', () => {
  expect(['e12', 'f3e4', '[ref=e5]', 'aria-ref=e6'].map(parseRef)).toEqual([
    'e12',
    'f3e4',
    'e5',
    'e6',
  ]);
  expect(['em', '#e12', 'e12 a', 'text=e1'].map(parseRef)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

it('matches address globs', () => {
  const test = (glob: string, url: string) => globToRegex(glob).test(url);
  expect(test('**/orders/*', 'https://a.com/x/orders/7')).toBe(true);
  expect(test('**/orders/*', 'https://a.com/orders/7/edit')).toBe(false);
  expect(test('/login', 'https://a.com/login')).toBe(true);
  expect(test('/login', 'https://a.com/login?x=1')).toBe(false);
  expect(test('https://a.com', 'https://a.com/')).toBe(true);
});

it('matches the addresses of requests', () => {
  const test = (text: string, url: string) => urlMatcher({ text })(url);
  expect(test('/api/users', 'https://a.com/api/users?page=2')).toBe(true);
  expect(test('api/*/items', 'https://a.com/api/7/items/3')).toBe(true);
  expect(test('**/api/users', 'https://a.com/api/users?page=2')).toBe(true);
  expect(test('**/api/users', 'https://a.com/api/users/7')).toBe(false);
  expect(test('**/*.js', 'https://a.com/data.json')).toBe(false);
  expect(test('**/*.{png,jpg}', 'https://a.com/x/logo.jpg?v=1')).toBe(true);
  expect(test('**/*.{png,jpg}', 'https://a.com/x/logo.gif')).toBe(false);
  expect(test('https://a.com/**', 'https://b.com/?u=https://a.com/')).toBe(false);
  expect(urlMatcher()('https://a.com/')).toBe(true);
  const sticky = urlMatcher({ regex: 'API', flags: 'gi' });
  expect([sticky('/api'), sticky('/api')]).toEqual([true, true]);
});

it('puts hidden credentials back when a route passes headers on', () => {
  const original = { Authorization: 'Bearer abc', 'X-Kind': 'k' };
  expect(
    restoreHidden({ authorization: '[hidden]', 'x-kind': 'other', 'x-new': '[hidden]' }, original),
  ).toEqual({ authorization: 'Bearer abc', 'x-kind': 'other', 'x-new': '[hidden]' });
});

describe('screenshot parts', () => {
  const area = (width: number, height: number) => divideArea({ x: 0, y: 10, width, height });
  it('keeps what a model can read as it is', () =>
    expect(area(1280, 900)).toEqual({
      parts: [{ x: 0, y: 10, width: 1280, height: 900 }],
      scale: 1,
      missing: 0,
    }));
  it('cuts high areas into equal parts without gaps', () => {
    const { parts, missing } = area(1280, 5001);
    expect(parts.map(({ y }) => y)).toEqual([10, 1677, 3344]);
    expect(missing).toBe(0);
  });
  it('scales wide areas and stops at the most images', () => {
    const { parts, scale, missing } = area(5000, 100_000);
    expect(scale).toBe(0.5);
    expect(parts).toHaveLength(MAX_PARTS);
    for (const { height } of parts) expect(height * scale).toBeLessThanOrEqual(MAX_IMAGE_SIDE);
    expect(missing).toBe(100_000 - MAX_PARTS * 5000);
  });
});

describe('snapshot differences', () => {
  const lines = (changes: Record<number, string> = {}) =>
    [
      '- main:',
      ...Array.from({ length: 20 }, (_, i) => `  - item:\n    - text ${changes[i] ?? i}`),
    ].join('\n');
  afterEach(() => void vi.useRealTimers());

  it('show changed lines below their parents', () => {
    expect(diffSnapshots(lines(), lines())).toBe('');
    expect(diffSnapshots(lines(), lines({ 3: 'new' }))).toBe(
      '  - main:\n    - item:\n-     - text 3\n+     - text new',
    );
    expect(diffSnapshots(lines(), `${lines()}\n- button "Save"`)).toBe('+ - button "Save"');
  });
  it('are not used when most of the page changed', () =>
    expect(diffSnapshots(lines(), lines().replace(/text/g, 'other'))).toBeUndefined());
  it('refer to the last snapshot of the same page, session and options', () => {
    vi.useFakeTimers();
    const take = (session: string, url: string, whole: string, options = '', text = whole) =>
      shortenRepeated(session, { id: 1, url }, options, { text, whole, limit: 20_000 });
    expect(take('a', '/x', lines())).toBe(lines());
    expect(take('b', '/x', lines())).toBe(lines());
    expect(take('a', '/x', lines())).toContain('Nothing changed');
    expect(take('a', '/x', lines({ 1: 'z' }))).toContain('+     - text z');
    expect(take('a', '/y', lines())).toBe(lines());
    expect(take('a', '/y', lines(), 'form')).toBe(lines());
    // A search in between changes nothing.
    const search = { text: 'found', limit: 20_000 };
    expect(shortenRepeated('a', { id: 1, url: '/y' }, 'form', search)).toBe('found');
    expect(take('a', '/y', lines(), 'form')).toContain('Nothing changed');
    vi.advanceTimersByTime(FORGET_MS + 1);
    expect(take('a', '/y', lines(), 'form')).toBe(lines());
  });
});

it('compares pages as a whole that are too long to be shown', () => {
  const page = (last: string) =>
    [...Array.from({ length: 900 }, (_, i) => `- row "r${i}"`), `- text: ${last}`].join('\n');
  /** Take a snapshot of which 2000 characters are asked for, and perhaps not quite as many shown. */
  const take = (whole: string, shown = 2000) => {
    const snapshot = { text: whole.slice(0, shown), whole, limit: 2000 };
    return shortenRepeated('long', { id: 7, url: '/z' }, '', snapshot);
  };
  expect(take(page('one'), 1990)).toHaveLength(1990);
  const second = take(page('two'));
  expect(second).toMatch(/longer than what is shown; use search for the rest\.\n/);
  expect(second).toMatch(/- - text: one\n\+ - text: two$/);
  expect(take(page('two'))).toMatch(/^Nothing changed .*longer than what is shown/);
  // Asking for more shows more.
  const [url, whole] = ['/z', page('two')];
  const more = { text: whole.slice(0, 5000), whole, limit: 5000 };
  expect(shortenRepeated('long', { id: 7, url }, '', more)).toBe(more.text);
});

describe('the size limit of repeated snapshots', () => {
  const buttons = (count: number, name: string) =>
    Array.from({ length: count }, (_, i) => `- button "${name} ${i}"`).join('\n');
  /** Take a snapshot that is cut to a limit, in a session of its own for each test. */
  const taker =
    (session: string) =>
    (whole: string, limit: number, full = false) => {
      const snapshot = { text: whole.slice(0, limit), whole, limit };
      return shortenRepeated(session, { id: 8, url: '/app' }, '', snapshot, full);
    };

  it('starts anew with other content at the same address', () => {
    const take = taker('replaced');
    take(buttons(100, 'Open'), 1000);
    const next = buttons(100, 'Delete');
    expect(take(next, 200)).toBe(next.slice(0, 200));
    expect(take(next, 900)).toBe(next.slice(0, 900));
    expect(take(next, 900)).toMatch(/^Nothing changed/);
  });
  it('is the one of a full snapshot when that did not show what had changed', () => {
    const take = taker('full');
    const page = buttons(100, 'Open');
    take(page, 1000);
    const changed = page.replace('Open 30', 'Close 30');
    expect(take(changed, 200, true)).toBe(changed.slice(0, 200));
    expect(take(changed, 900)).toContain('Close 30');
  });
  it('stays when a full snapshot shows less of the same page', () => {
    const take = taker('same');
    const page = buttons(100, 'Open');
    take(page, 1000);
    expect(take(page, 200, true)).toBe(page.slice(0, 200));
    expect(take(page, 900)).toMatch(/^Nothing changed/);
  });
});

describe('snapshot text', () => {
  const text = '- main:\n  - list:\n    - item "One"\n    - item "Two"\n  - button "Save"';
  it('keeps the ancestors of matches', () =>
    expect(compactSnapshot(text, 'two')).toBe('- main:\n  - list:\n    - item "Two"'));
  it('accepts text that is not a valid pattern', () =>
    expect(compactSnapshot('- a "("', '(')).toBe('- a "("'));
  it('drops icon glyphs, empty elements and plain wrappers, but nothing clickable', () => {
    const raw = [
      '- generic [ref=e1]:',
      '  - generic [ref=e2]:',
      '    - generic [ref=e3] [cursor=pointer]:',
      '      - generic [ref=e4]: \uE601',
      '      - generic [ref=e5]: Orders',
      '    - generic [ref=e6]',
      '    - generic [ref=e7] [cursor=pointer]',
      '    - text: \uE602',
    ].join('\n');
    expect(compactSnapshot(raw)).toBe(
      '- generic [ref=e2]:\n  - generic [ref=e3] [cursor=pointer]:\n    - generic [ref=e5]: Orders\n  - generic [ref=e7] [cursor=pointer]',
    );
  });
  it('shortens long runs, keeps selected items, and still finds the hidden ones', () => {
    const items = Array.from(
      { length: 1000 },
      (_, i) => `  - treeitem "t${i}"${i === 500 ? ' [selected]' : ''}`,
    );
    const raw = ['- tree:', ...items, '- button "Run"'].join('\n');
    const compact = compactSnapshot(raw);
    expect(compact.split('\n')).toHaveLength(19);
    expect(compact).toContain('"t500" [selected]');
    expect(compact).toContain('… 984 more treeitem items');
    expect(compact).toContain('- button "Run"');
    expect(compactSnapshot(raw, 't777"')).toBe('- tree:\n  - treeitem "t777"');
  });
  it('shortens long lines around the match', () => {
    const raw = `- cell "${'x'.repeat(5000)}NEEDLE${'y'.repeat(5000)}"`;
    expect(compactSnapshot(raw).length).toBeLessThan(450);
    const found = compactSnapshot(raw, 'needle');
    expect(found).toContain('NEEDLE');
    expect(found.length).toBeLessThan(450);
  });
  it('cuts at a line and says so', () =>
    expect(limitSnapshot(text, 20)).toMatch(/^- main:\n  - list:\n… \d+ more characters/));
});

describe('dialogs in a snapshot that has to be cut', () => {
  const rows = (count: number, name = 'row') =>
    Array.from({ length: count }, (_, i) => `  - paragraph: ${name} ${i}`);
  const page = ['- main:', ...rows(200)];
  const confirm = ['- dialog "Confirm" [ref=e8]:', '  - button "Pay now" [ref=e9]'];
  const cut = (lines: string[], maxChars = 1000) => limitSnapshot(lines.join('\n'), maxChars);

  it('come before the rest, without what is around them', () => {
    const nested = confirm.map((line) => `    ${line}`);
    const text = cut([...page, '- generic [ref=e7]:', '  - iframe [ref=e6]:', ...nested]);
    const [intro, ...lines] = text.split('\n');
    expect(intro).toMatch(/^Dialogs come first/);
    expect(lines.slice(0, 5)).toEqual([...confirm, 'Rest of the page:', ...page.slice(0, 2)]);
    expect(text).toMatch(/\n… \d+ more characters\. Narrow it/);
    expect(text.length).toBeLessThan(1200);
  });
  it.each(['- \'dialog "Really: delete?" [ref=e8]\':', '- alertdialog [ref=e8]:'])(
    'are found as %s',
    (line) => expect(cut([...page, line, confirm[1]])).toContain(`${line}\n${confirm[1]}\nRest`),
  );
  it('are shown once and whole when the cut would go through them', () => {
    const long = ['- dialog "Form" [ref=e8]:', ...rows(20, 'field'), '  - button "Save"'];
    const text = cut([...page.slice(0, 30), ...long, ...page]);
    expect(text).toContain(`${long.join('\n')}\nRest of the page:`);
    expect(text.match(/dialog "Form"/g)).toHaveLength(1);
  });
  it('leave a part for the page, and the last one is the most important', () => {
    const long = ['- dialog "Long" [ref=e5]:', ...rows(200, 'term')];
    const text = cut([...page, ...long, ...confirm]);
    expect(text).toMatch(/first.*\n- dialog "Confirm".*\n.*Pay now.*\n- dialog "Long"/);
    expect(text).toContain('Rest of the page:\n- main:\n  - paragraph: row 0\n');
    expect(text.length).toBeLessThan(1300);
  });
  it('stay where they are when they are shown anyway, and when there is nothing else', () => {
    const text = cut([...confirm, ...page]);
    expect(text.startsWith(`${confirm.join('\n')}\n- main:`)).toBe(true);
    expect(text).not.toContain('come first');
    expect(cut([confirm[0], ...rows(200)])).not.toContain('come first');
    expect(cut([...page, ...confirm], 1e6)).toBe([...page, ...confirm].join('\n'));
  });
  it('are all shown when a long one comes after a short one', () => {
    const long = ['- dialog "Terms" [ref=e5]:', ...rows(200, 'term')];
    const text = cut([...confirm, ...page, ...long]);
    expect(text).toContain(`\n${confirm.join('\n')}\nRest of the page:`);
    expect(text).toMatch(/^Dialogs come first.*\n- dialog "Terms".*\n {2}- paragraph: term 0\n/);
    expect(text.length).toBeLessThan(1300);
  });
  describe('of which there are several', () => {
    /** Open dialogs of the same length, the last one in front, each with a button at its end. */
    const several = (count: number, fields: number) =>
      Array.from({ length: count }, (_, i) => i + 10).map((i) => [
        `- dialog "Item ${i}" [ref=e${i}]:`,
        ...rows(fields, `field ${i}`),
        `  - button "Save ${i}"`,
      ]);
    const saves = (text: string) => [...text.matchAll(/button "Save (\d+)"/g)].map(([, i]) => +i);

    it.each([
      [5, 160, 20_000, [14, 13, 12]],
      [3, 40, 4000, [12, 11]],
      [5, 0, 190, [14, 13]],
      [40, 0, 320, [49, 48, 47, 46]],
    ])(
      'are shown whole as far as they fit: %i with %i fields in %i',
      (count, fields, max, shown) => {
        const text = cut([...rows(2000), ...several(count, fields).flat()], max);
        expect(saves(text)).toEqual(shown);
        // The limit holds but for a few sentences, however many dialogs there are.
        expect(text.length).toBeLessThan(max + 600);
      },
    );
    it('are named when nothing of them is shown', () => {
      const text = cut([...page, ...several(5, 0).flat()], 190);
      expect(text).toContain(
        '\n… 3 more dialogs: dialog "Item 12" [ref=e12], dialog "Item 11" [ref=e11], dialog "Item 10" [ref=e10]. Narrow it',
      );
      expect(cut([...page, ...several(40, 0).flat()], 320)).toMatch(
        /\n… 36 more dialogs: dialog "Item 45".*, dialog "Item 43" \[ref=e43\] and 33 more\. Narrow/,
      );
    });
    it('are all begun when none of them fits', () => {
      const text = cut([...page, ...several(3, 200).flat()], 4000);
      for (const i of [10, 11, 12])
        expect(text).toContain(`- dialog "Item ${i}" [ref=e${i}]:\n  - `);
      expect(text).not.toContain('more dialogs');
    });
    it.each([320, 1000, 4000, 20_000])('always show the one in front, in %i', (max) => {
      const dialog = (name: string, length: number) => [
        `- dialog "${name}" [ref=e8]:`,
        `  - button "Use ${name}"`,
        ...rows(Math.round(length / 24), 'some more text'),
      ];
      for (const front of [0.5, 0.8, 1, 3])
        for (const behind of [0.2, 0.5, 0.7, 0.74, 3]) {
          const others = Array(3)
            .fill(dialog('Behind', max * behind))
            .flat();
          const lines = [...rows(2000), ...others, ...dialog('Front', max * front)];
          expect(cut(lines, max), `${front} and ${behind}`).toContain('button "Use Front"');
        }
    });
    it('do not take the space of the one in front, which is longer', () => {
      const front = ['- dialog "Front" [ref=e9]:', ...rows(50, 'field'), '  - button "Save 9"'];
      const text = cut([...page, ...page, ...several(2, 25).flat(), ...front], 3000);
      expect(saves(text)[0]).toBe(9);
    });
  });
  it('do not come first when they are hidden', () => {
    const hidden = ['- dialog [aria-hidden] [ref=e5]:', ...rows(200, 'term')];
    const text = cut([...confirm, ...page, ...hidden]);
    expect(text.startsWith(`${confirm.join('\n')}\n- main:`)).toBe(true);
    expect(text).not.toContain('come first');
  });
  it('are not mistaken for texts about dialogs', () =>
    expect(cut([...page, '- text: dialog', '- button "dialog"'])).not.toContain('come first'));
  it('do not break a very small limit', () =>
    expect(cut([...page, ...confirm], 10)).toMatch(/more characters/));
});

describe('network helpers', () => {
  it('hides credentials', () =>
    expect(redactHeaders({ Cookie: 'a', Authorization: 'b', 'X-Other': 'c' })).toEqual({
      cookie: '[hidden]',
      authorization: '[hidden]',
      'x-other': 'c',
    }));
  it('knows credential headers beyond the standard ones, and leaves the others', () => {
    const secret = ['Set-Cookie', 'X-Auth-Token', 'X-Api-Key', 'X-Amz-Security-Token', 'X-Auth'];
    const plain = ['Access-Control-Allow-Credentials', 'WWW-Authenticate', 'ETag', 'X-Request-Id'];
    const headers = redactHeaders(Object.fromEntries([...secret, ...plain].map((n) => [n, 'v'])));
    expect(Object.keys(headers).filter((name) => headers[name] === '[hidden]')).toEqual(
      secret.map((name) => name.toLowerCase()),
    );
    expect(redactHeaders({ Referer: 'https://a.com/?token=abc&q=1' }).referer).toBe(
      'https://a.com/?token=[hidden]&q=1',
    );
  });
  it('goes by the meaning of a name, not its style', () => {
    for (const name of ['access_token', 'accessToken', 'user[password]', 'newPwd', 'csrf-token'])
      expect(isSecretName(name), name).toBe(true);
    for (const name of [
      'nextPageToken',
      'max_tokens',
      'token_type',
      'token_endpoint',
      'expires_in',
      'secretary',
      'key',
      'username',
    ])
      expect(isSecretName(name), name).toBe(false);
  });
  it('hides credentials in addresses', () =>
    expect(redactUrl('/cb?code=1&access_token=a.b-c&x=2#id_token=d')).toBe(
      '/cb?code=1&access_token=[hidden]&x=2#id_token=[hidden]',
    ));
  it('hides credentials in JSON and changes nothing else', () => {
    const body = `{ "user": "a",\n "password" : "p\\"w", "otp":123456, "id":12345678901234567890, "ok":true, "token":null, "link":"https://a.com/?sig=s&n=1", "nested":[{"refreshToken":"r"}]}`;
    const hidden = redactBody(body);
    expect(hidden).toBe(
      `{ "user": "a",\n "password" : "[hidden]", "otp":"[hidden]", "id":12345678901234567890, "ok":true, "token":null, "link":"https://a.com/?sig=[hidden]&n=1", "nested":[{"refreshToken":"[hidden]"}]}`,
    );
    expect(() => JSON.parse(hidden)).not.toThrow();
  });
  it('hides credentials that were cut off', () => {
    expect(redactBody('{"a":1,"password":"sec')).toBe('{"a":1,"password":"[hidden]"');
    expect(redactBody('{"password":"sec\\')).toBe('{"password":"[hidden]"');
  });
  it('hides credentials in form data', () => {
    expect(redactBody('user=a&password=p%20w&next=/x')).toBe('user=a&password=[hidden]&next=/x');
    const part = (name: string, value: string) =>
      `--B\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    expect(redactBody(`${part('user', 'a')}${part('password', 'p\r\nw')}--B--`)).toBe(
      `${part('user', 'a')}${part('password', '[hidden]')}--B--`,
    );
  });
  it('stays fast on bodies made to be slow', () => {
    const start = performance.now();
    for (const unit of ['"', '\\"', '"a":"', 'a=', '&', '\r\n', 'content-disposition: form-data; '])
      redactBody(unit.repeat(100_000 / unit.length));
    expect(performance.now() - start).toBeLessThan(2000);
  });
  it('cannot be broken out of by request data', () => {
    const source = requestExpression('/x"+alert(1)+"', { body: { a: '`${1}</script>' } });
    expect(() => new Function(`return ${source}`)).not.toThrow();
    expect(source).toContain('"/x\\"+alert(1)+\\""');
  });
});

describe('waiting for work that never ends', () => {
  const never = new Promise<string>(() => undefined);

  it('goes on with a substitute when the time is up', async () => {
    expect(await within(never, 5, 'late')).toBe('late');
    expect(await within(Promise.resolve('done'), 5, 'late')).toBe('done');
    await expect(within(Promise.reject(new Error('no')), 5, 'late')).rejects.toThrow('no');
  });
  it('ends with the reason of the abort, also of an earlier one', async () => {
    const abort = new AbortController();
    const waiting = expect(untilAborted(never, abort.signal)).rejects.toThrow('stop');
    abort.abort(new Error('stop'));
    await waiting;
    await expect(untilAborted(never, abort.signal)).rejects.toThrow('stop');
    expect(await untilAborted(Promise.resolve(1))).toBe(1);
  });
});

describe('note about iframes that were left out', () => {
  afterEach(() => void vi.useRealTimers());
  it('names them without queries, which may contain credentials', () =>
    expect(describeUnread(['https://a.com/x?token=1#y'])).toBe(
      'Note: page.frames() left out 1 iframe that has not loaded or does not answer: https://a.com/x',
    ));
  it('is given again only for others, in another tab or after a while', () => {
    vi.useFakeTimers();
    const note = (session: string, tabId: number, ...addresses: string[]) =>
      noteUnread(session, { tabId, addresses });
    expect(note('a', 1, '/x?token=1')).toContain('1 iframe that');
    expect(note('a', 1, '/x?token=2')).toBeUndefined();
    expect(note('a', 1, '/x', '/x')).toBeUndefined();
    expect(note('a', 1, '/x', '/y')).toContain('2 iframes that');
    expect(note('a', 2, '/x')).toBeDefined();
    expect(note('b', 1, '/x')).toBeDefined();
    expect(note('a', 1)).toBeUndefined();
    expect(noteUnread('a', undefined)).toBeUndefined();
    vi.advanceTimersByTime(FORGET_MS + 1);
    expect(note('a', 1, '/x')).toBeDefined();
    forgetHints('a');
    expect(note('a', 1, '/x')).toBeDefined();
  });
  it('counts only those as told that it has named', () => {
    const note = (...addresses: string[]) => noteUnread('named', { tabId: 1, addresses });
    expect(note('/a', '/b', '/c', '/d', '/e')).toContain('5 iframes that');
    // Those that are new come first, so that they are named.
    expect(note('/a', '/b', '/c', '/d', '/e')).toMatch(
      /5 iframes that .*: \/d, \/e, \/a and 2 more$/,
    );
    expect(note('/a', '/b', '/c', '/d', '/e')).toBeUndefined();
    expect(note('/a', '/b', '/c', '/f')).toMatch(/: \/f, \/a, \/b and 1 more$/);
    expect(note('/e')).toBeUndefined();
    forgetHints('named');
  });
  it('stays short when there are many', () =>
    expect(describeUnread(['/a', '', '/c', '/d', '/e'])).toBe(
      'Note: page.frames() left out 5 iframes that have not loaded or do not answer: /a, (no address), /c and 2 more',
    ));
});
