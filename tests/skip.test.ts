import { describe, expect, it } from 'vitest';
import { skippedText } from '../packages/engine/src/runs';
import { plainTexts } from '../packages/engine/src/skip';
import { compactSnapshot } from '../packages/extension/src/background/snapshot';

describe('plainTexts', () => {
  it.each([
    ['Order 42', [['order', '42']]],
    ['商品编码|查询', [['商品编码'], ['查询']]],
    ['4242', [['4242']]],
  ])('takes %s for texts of the page', (search, texts) => {
    expect(plainTexts(search)).toEqual(texts);
  });

  it.each(['button', 'Text|Total', 'check', 'e12', 'f3e4', 'a.*b', 'button "Save"', '^- row', 'x'])(
    'does not take %s for one, because it may match the rest of a snapshot',
    (search) => expect(plainTexts(search)).toBeUndefined(),
  );
});

describe('items that the engine left out', () => {
  it('are described like those that are left out here', () => {
    const items = Array.from({ length: 15 }, (_, i) => `    - row "r${i}"`);
    const raw = ['- table:', '  - rowgroup:', ...items, `    - text: ${skippedText(985)}`];
    expect(compactSnapshot(raw.join('\n'))).toMatch(
      /row "r14"\n {4}- … 985 more row items; use search to find one$/,
    );
  });

  it('do not swallow a text next to them', () => {
    const raw = `- list:\n  - listitem: a\n  - text: ${skippedText(50)} Total 65`;
    expect(compactSnapshot(raw)).toContain(
      '- text: … 50 more listitem items; use search to find one Total 65',
    );
  });
});
