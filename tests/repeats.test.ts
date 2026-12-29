import { expect, it } from 'vitest';
import { noteRepeats } from '../packages/extension/src/background/script-runner';

it('notices once per session that scripts begin alike', () => {
  const helper = `const read = async () => { ${'x();'.repeat(200)} };`;
  expect(noteRepeats('a', `${helper} return 1`)).toBeUndefined();
  expect(noteRepeats('b', `${helper} return 2`)).toBeUndefined();
  expect(noteRepeats('a', 'return 5')).toBeUndefined();
  expect(noteRepeats('a', `${helper} return 2`)).toBe(helper.length + ' return '.length);
  expect(noteRepeats('a', `${helper} return 3`)).toBeUndefined();
  // Short scripts are cheap to repeat.
  expect(noteRepeats('c', 'return await page.title()')).toBeUndefined();
  expect(noteRepeats('c', 'return await page.title()')).toBeUndefined();
});
