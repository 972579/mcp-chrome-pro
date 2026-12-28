import { describe, expect, it } from 'vitest';
import { parseRef } from '../packages/extension/src/background/engine-client';
import { findKey, modifierMask, parseChord } from '../packages/extension/src/background/keyboard';
import { requestExpression } from '../packages/extension/src/background/network';
import { globToRegex } from '../packages/extension/src/background/page-api';
import { isPrivateUrl } from '../packages/extension/src/background/private-pages';
import {
  isSecretName,
  redactBody,
  redactHeaders,
  redactUrl,
} from '../packages/extension/src/background/redact';
import { compactSnapshot, limitSnapshot } from '../packages/extension/src/background/snapshot';
import { findTab, matchTab, parseUrl } from '../packages/extension/src/background/tabs';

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
