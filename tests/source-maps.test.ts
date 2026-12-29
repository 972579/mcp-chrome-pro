import { describe, expect, it } from 'vitest';
import { originalPlace, sourceName } from '../packages/extension/src/background/source-maps';

describe('sourceName', () => {
  it.each([
    ['webpack://my-app/./src/a.scss?3f2a', 'src/a.scss'],
    ['webpack:///./src/a.less', 'src/a.less'],
    ['http://a/css/a.scss', '/css/a.scss'],
    ['http://b/a.scss', 'http://b/a.scss'],
    ['file:///Users/me/my%20app/a.scss', '/Users/me/my app/a.scss'],
    ['../src/a.scss', '../src/a.scss'],
  ])('writes %s as %s', (source, name) => expect(sourceName(source, 'http://a')).toBe(name));
});

describe('originalPlace', () => {
  const map = { version: 3, sources: ['a.scss'], names: [], mappings: 'AACA' };
  const sheet = (sourceMapURL: string) => ({ sourceURL: 'http://a/x/a.css', sourceMapURL });
  const ask = (() => Promise.reject(new Error('asked'))) as never;
  const place = (url: string) => originalPlace(ask, sheet(url), 0, 5, 'http://a');

  it('reads maps in the stylesheet itself, however they are encoded', async () => {
    const text = JSON.stringify(map);
    expect(await place(`data:application/json,${encodeURIComponent(text)}`)).toBe('/x/a.scss:2');
    expect(await place(`data:application/json;charset=utf-8;base64,${btoa(text)}`)).toBe(
      '/x/a.scss:2',
    );
  });

  it('says nothing when there is no map that can be used', async () => {
    for (const url of [
      '',
      'data:application/json,{',
      'http://b/a.css.map',
      'missing.map',
      'http://[',
    ])
      expect(await place(url), url).toBeUndefined();
  });
});
