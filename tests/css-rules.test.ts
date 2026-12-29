import { describe, expect, it } from 'vitest';
import {
  mergeRules,
  nestSelector,
  parseRules,
  rulesText,
  selectorOf,
  type Declaration,
} from '../packages/engine/src/css-rules';
import { targetsOf } from '../packages/engine/src/selectors';

const SIDES = ['top', 'right', 'bottom', 'left'];
/** Stands in for the browser, which knows what a shorthand sets. */
const longhandsOf = ({ name }: Declaration) =>
  name === 'margin' ? SIDES.map((side) => `margin-${side}`) : [name];
/** What several pieces of CSS come to, one after the other. */
const merge = (...steps: string[]) =>
  rulesText(
    steps.map(parseRules).reduce((rules, step) => mergeRules(rules, step, longhandsOf), []),
  ).replace(/\s+/g, ' ');

describe('parseRules', () => {
  it('keeps values as they were written, whatever is in them', () => {
    const css = `/* a { } */ .a { color: #E60012; background: url(data:image/png;base64,AA==) /* x */ no-repeat; content: "};{"; COLOR: red !important; --Map: { a: b; }; width: calc(1px + (2px)) }`;
    expect(parseRules(css)).toEqual([
      {
        path: ['.a'],
        declarations: [
          { name: 'color', value: '#E60012', important: false },
          {
            name: 'background',
            value: 'url(data:image/png;base64,AA==)   no-repeat',
            important: false,
          },
          { name: 'content', value: '"};{"', important: false },
          { name: 'color', value: 'red', important: true },
          { name: '--Map', value: '{ a: b; }', important: false },
          { name: 'width', value: 'calc(1px + (2px))', important: false },
        ],
      },
    ]);
  });

  it('knows nested rules, conditions and other rules', () => {
    const css = `@layer base, theme; @media (min-width: 10px) { .a { color: red; &:hover { color: blue } } }
      @keyframes spin { to { rotate: 1turn } } .b { @media print { display: none } }`;
    expect(parseRules(css).map(({ path, raw }) => [...path, ...(raw ? ['raw'] : [])])).toEqual([
      ['@layer base, theme', 'raw'],
      ['@media (min-width: 10px)', '.a'],
      ['@media (min-width: 10px)', '.a', '&:hover'],
      ['@keyframes spin', 'raw'],
      ['.b', '@media print'],
    ]);
  });

  it('does not hang on CSS that is cut off', () => {
    for (const css of [
      '.a { color: red',
      '.a { content: "x',
      '.a',
      '} .b { top: 0 }',
      '.a { --x: {',
      '/*',
    ])
      expect(() => parseRules(css)).not.toThrow();
  });
});

describe('mergeRules', () => {
  it('puts a new value in the place of the earlier one', () => {
    expect(merge('.a { margin-top: 8px; color: red }', '.a { margin-top: 12px }')).toBe(
      '.a { color: red; margin-top: 12px; }',
    );
    expect(merge('.a { margin: 20px }', '.a { margin-top: 8px }')).toBe(
      '.a { margin: 20px; margin-top: 8px; }',
    );
    expect(merge('.a { margin-top: 8px }', '.a{margin:0}')).toBe('.a { margin: 0; }');
  });

  it('keeps what is important unless the new one is, too', () => {
    expect(merge('.a { color: red !important }', '.a { color: blue }')).toBe(
      '.a { color: red !important; color: blue; }',
    );
    expect(merge('.a { color: red !important }', '.a { color: blue !important }')).toBe(
      '.a { color: blue !important; }',
    );
  });

  it('does not move a rule past another one that sets the same', () => {
    expect(merge('.a { color: red; top: 0 }', '.b { color: blue }', '.a { color: green }')).toBe(
      '.a { top: 0; } .b { color: blue; } .a { color: green; }',
    );
    expect(merge('.a { color: red }', '.b { top: 0 }', '.a { color: green }')).toBe(
      '.b { top: 0; } .a { color: green; }',
    );
  });

  it('tells rules in different conditions apart, and counts animations once', () => {
    expect(merge('.a { top: 0 }', '@media print { .a { top: 1px } }')).toBe(
      '.a { top: 0; } @media print { .a { top: 1px; } }',
    );
    expect(merge('@keyframes k { to { top: 0 } }', '@keyframes k { to { top: 1px } }')).toBe(
      '@keyframes k { to { top: 1px } }',
    );
  });
});

describe('selectors', () => {
  it('of nested rules contain those around them', () => {
    expect(selectorOf(['@media print', '.a, .b', '&:hover, .c'])).toBe(
      ':is(.a, .b):hover, :is(.a, .b) .c',
    );
    expect(nestSelector('.a', `[title='A&B'], & [title="A&B"], .x\\&`)).toBe(
      `:is(.a) [title='A&B'], :is(.a) [title="A&B"], :is(.a) .x\\&`,
    );
  });

  it('are split into elements and their parts', () => {
    expect(targetsOf('.a::before, .b:after, .c:is(.d, .e), [x="::before"]')).toEqual([
      { elements: '.a:where(*)', pseudo: '::before' },
      { elements: '.b:where(*)', pseudo: '::after' },
      { elements: '.c:is(.d, .e)' },
      { elements: '[x="::before"]' },
    ]);
  });
});
