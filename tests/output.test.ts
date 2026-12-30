import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fitOutput, MAX_OUTPUT_CHARS } from '../packages/extension/src/background/output';
import { fileText } from '../packages/extension/src/sandbox/file-text';

describe('fitOutput', () => {
  const head = ['[tab 1] Title http://x/', 'Note: something'];

  it('shows everything in order when it fits', () => {
    expect(fitOutput({ head, logs: ['a', 'b'], output: '42' })).toBe(
      '[tab 1] Title http://x/\nNote: something\na\nb\n=> 42',
    );
    expect(fitOutput({ head, logs: [], error: 'no' })).toBe(
      '[tab 1] Title http://x/\nNote: something\nError: no',
    );
  });

  it('cuts console output, not the error or the value', () => {
    const logs = Array.from({ length: 5000 }, (_, i) => `line ${i} ${'x'.repeat(20)}`);
    for (const rest of [{ error: 'It went wrong' }, { output: 'the value' }]) {
      const text = fitOutput({ head, logs, ...rest });
      expect(text.length).toBeLessThan(MAX_OUTPUT_CHARS + 200);
      expect(text).toContain('line 0 ');
      expect(text).toContain('line 4999 ');
      expect(text).toMatch(/\d+ characters of console output left out/);
      expect(text).toMatch(/(Error: It went wrong|=> the value)$/);
    }
  });

  it('cuts a long value, tells how much is missing and how to get it, and keeps some logs', () => {
    const logs = ['first', 'y'.repeat(9000), 'last'];
    const text = fitOutput({ head, logs, output: 'v'.repeat(40_000), outputLength: 90_000 });
    expect(text.length).toBeLessThan(MAX_OUTPUT_CHARS + 400);
    expect(text).toContain('first');
    expect(text).toContain('last');
    const [, missing] = /… (\d+) more characters; .*page\.save\('data\.json', value\)/.exec(text)!;
    expect(Number(missing) + text.split('=> ')[1].indexOf('\n')).toBe(90_000);
  });
});

describe('notes', () => {
  it('never contain what marks the value, as programs look for that', () => {
    const folder = new URL('../packages/extension/src/background/', import.meta.url);
    const notes = readdirSync(folder)
      .flatMap((name) => readFileSync(new URL(name, folder), 'utf8').split('\n'))
      .filter((line) => /['"`]Note: /.test(line));
    expect(notes.length).toBeGreaterThan(10);
    expect(notes.filter((line) => line.includes('=> '))).toEqual([]);
  });
});

describe('fileText', () => {
  it('writes texts as they are and data as JSON', () => {
    expect(fileText('a.txt', 'x\ny')).toBe('x\ny');
    expect(fileText('a.csv', 'x;y')).toBe('x;y');
    expect(fileText('a.json', [{ a: 1 }])).toBe('[{"a":1}]');
    expect(() => fileText('a.json', undefined)).toThrow('nothing to write');
  });

  it('writes rows as CSV', () => {
    expect(fileText('a.csv', [['名称', 'a,b'], ['say "hi"', 'two\nlines'], 'one'])).toBe(
      '名称,"a,b"\n"say ""hi""","two\nlines"\none\n',
    );
    expect(
      fileText('A.CSV', [
        { id: 1, tags: ['x'] },
        { id: 2, name: null },
      ]),
    ).toBe('id,tags,name\n1,"[""x""]",\n2,,\n');
    expect(fileText('a.csv', [])).toBe('');
    // Every object has something under these names.
    const rows = [{ id: 1 }, { id: 2, constructor: '张三', toString: 'x' }];
    expect(fileText('a.csv', rows)).toBe('id,constructor,toString\n1,,\n2,张三,x\n');
  });
});
