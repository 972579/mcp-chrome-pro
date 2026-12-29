import { describe, expect, it } from 'vitest';
import {
  decide,
  mistakes,
  openShorthands,
  stylesOfPart,
  type MatchedStyles,
} from '../packages/extension/src/background/cascade';
import { placeOf } from '../packages/extension/src/background/explain';
import { describeDecisions, kebab } from '../packages/extension/src/background/styles';
import { styleRule } from '../packages/extension/src/sandbox/css-text';

/** A rule as the protocol sends it; `!` at the end of a value makes it important. */
const rule = (text: string, css: Record<string, string>, more: object = {}) => ({
  rule: {
    selectorList: { text },
    origin: 'regular',
    style: {
      range: { startLine: 0 },
      styleSheetId: 's',
      cssProperties: Object.entries(css).map(([name, value], startLine) => ({
        name,
        value: value.replace('!', ''),
        important: value.endsWith('!'),
        range: { startLine },
      })),
    },
    ...more,
  },
});
const layer = (text: string) => ({ layers: [{ text }] });
const winner = (styles: object, name = 'color') =>
  decide(styles as MatchedStyles).get(name)?.winner?.selector;

describe('decide', () => {
  it('takes the last rule, the style attribute, or whatever is important', () => {
    const [a, b] = [rule('.a', { color: 'red' }), rule('.b', { color: 'blue' })];
    const strong = rule('.c', { color: 'green!' });
    const inlineStyle = rule('', { color: 'pink' }).rule.style;
    expect(winner({ matchedCSSRules: [a, b] })).toBe('.b');
    expect(winner({ matchedCSSRules: [a, b], inlineStyle })).toBe('style attribute');
    expect(winner({ matchedCSSRules: [strong, a, b], inlineStyle })).toBe('.c');
    const urgent = rule('', { color: 'pink!' }).rule.style;
    expect(winner({ matchedCSSRules: [strong], inlineStyle: urgent })).toBe('style attribute');
  });

  it('turns the order of layers round for important declarations', () => {
    const base = (value: string) => rule('.base', { color: value }, layer('base'));
    const theme = (value: string) => rule('.theme', { color: value }, layer('theme'));
    const plain = (value: string) => rule('.plain', { color: value });
    expect(winner({ matchedCSSRules: [base('a'), theme('b'), plain('c')] })).toBe('.plain');
    expect(winner({ matchedCSSRules: [base('a!'), theme('b!'), plain('c!')] })).toBe('.base');
    expect(winner({ matchedCSSRules: [base('a'), theme('b!'), plain('c!')] })).toBe('.theme');
    // Rules of the browser come first and have no layer, either.
    const browser = rule('div', { color: 'x' }, { origin: 'user-agent' });
    expect(winner({ matchedCSSRules: [browser, base('a!'), plain('c!')] })).toBe('.base');
  });

  it('places attributes between the browser and the page', () => {
    const browser = rule('td', { width: '1px' }, { origin: 'user-agent' });
    const attributesStyle = rule('', { width: '77px' }).rule.style;
    expect(winner({ matchedCSSRules: [browser], attributesStyle }, 'width')).toBe('attribute');
    const page = rule('.x', { width: '5px' });
    expect(winner({ matchedCSSRules: [browser, page], attributesStyle }, 'width')).toBe('.x');
  });

  it('looks for inherited values further up, but only where they are inherited', () => {
    const inherited = [
      { matchedCSSRules: [] },
      { matchedCSSRules: [rule('body', { color: 'red', margin: '1px' })] },
    ];
    const found = decide({ inherited } as MatchedStyles, ['color', 'margin-top']);
    expect(found.get('color')).toMatchObject({ winner: { selector: 'body' }, inheritedFrom: 2 });
    expect(found.get('margin-top')).toEqual({ losers: [] });
  });

  it('knows what a shorthand with a variable sets, although the protocol does not say it', () => {
    const matchedCSSRules = [rule('.a', { 'padding-top': '1px', padding: 'var(--p)' })];
    const styles = { matchedCSSRules } as unknown as MatchedStyles;
    expect(openShorthands(styles)).toEqual(['padding']);
    const longhands = new Map([['padding', ['padding-top', 'padding-left']]]);
    const found = decide(styles, ['padding-top', 'padding-left'], longhands);
    expect([...found.values()].map(({ winner }) => winner?.value)).toEqual([
      'var(--p)',
      'var(--p)',
    ]);
  });

  it('names nested rules by all their selectors', () => {
    const nested = rule('&:hover, .b', { color: 'red' }, { nestingSelectors: ['.a', '.page'] });
    expect(winner({ matchedCSSRules: [nested] })).toBe('.page .a:hover, .page .a .b');
  });

  it('explains parts of elements, which inherit from the element', () => {
    const own = [rule('.a', { color: 'red' })];
    const matches = [rule('.a::before', { width: '1px' })];
    const styles = { matchedCSSRules: own, pseudoElements: [{ pseudoType: 'before', matches }] };
    const part = stylesOfPart(styles as unknown as MatchedStyles, 'before');
    const found = decide(part, ['width', 'color']);
    expect(found.get('width')?.winner?.selector).toBe('.a::before');
    expect(found.get('color')).toMatchObject({ winner: { selector: '.a' }, inheritedFrom: 1 });
  });

  it('finds mistakes, but not what is meant for other browsers', () => {
    const css = {
      widht: '5px',
      '-moz-appearance': 'none',
      '*zoom': '1',
      width: '-moz-fit-content',
      filter: 'progid:x',
      color: 'rde',
    };
    const entry = rule('.a', css);
    for (const property of entry.rule.style.cssProperties)
      Object.assign(property, { parsedOk: false });
    const styles = { matchedCSSRules: [entry] } as unknown as MatchedStyles;
    expect(mistakes(styles).map(({ name }) => name)).toEqual(['widht', 'color']);
    // A second declaration for the same property shows that somebody knows about it.
    entry.rule.style.cssProperties.push({
      ...entry.rule.style.cssProperties[5],
      parsedOk: true,
    } as never);
    expect(mistakes(styles).map(({ name }) => name)).toEqual(['widht']);
  });

  it('puts what one declaration sets into one line, and says what it overrides', () => {
    const margins = ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'];
    const all = rule('.a', { margin: '20px' });
    Object.assign(all.rule.style.cssProperties[0], {
      longhandProperties: margins.map((name) => ({ name, value: '20px' })),
    });
    const lines = (rules: object[], computed: Record<string, string>) =>
      describeDecisions(
        decide({ matchedCSSRules: rules } as MatchedStyles),
        new Map(Object.entries(computed)),
        ({ line }) => `a.css:${line! + 1}`,
      );
    const wide = Object.fromEntries(margins.map((name) => [name, '20px']));
    expect(lines([all], wide)).toEqual(['margin: 20px ← .a { margin: 20px } (a.css:1)']);
    const top = rule('.b', { 'margin-top': '0!' }, { media: [{ text: 'print' }] });
    expect(lines([all, top], { ...wide, 'margin-top': '0px' })).toEqual([
      'margin-top: 0px ← .b { margin-top: 0 !important } (a.css:1) in @media print; overrides .a { margin: 20px } (a.css:1)',
      'margin-right, margin-bottom, margin-left: 20px ← .a { margin: 20px } (a.css:1)',
    ]);
    expect(lines([rule('.c', { width: '160px' })], { width: '120px' })[0]).toContain(
      'the layout gives it another size',
    );
  });
});

describe('placeOf', () => {
  const header = { styleSheetId: 's', startLine: 4, isInline: false, sourceURL: '' };
  const place = (more: object, file?: string) =>
    placeOf({ line: 2 }, { ...header, ...more }, file, 'http://a');
  it('names the file and line of the source where they are known', () => {
    expect(place({ sourceURL: 'http://a/x/app.css?v=3' })).toBe('/x/app.css:3');
    expect(place({ sourceURL: 'http://b/app.css' })).toBe('http://b/app.css:3');
    expect(place({ sourceURL: 'http://a/', isInline: true })).toBe('<style> in /:7');
    expect(place({})).toBe('added by a script');
    expect(place({}, '/repo/a.css')).toBe('/repo/a.css:3');
    // The line in the compiled CSS is not that of the component.
    expect(place({}, '/repo/Card.vue')).toBe('/repo/Card.vue');
  });
});

describe('names of properties', () => {
  it('are written with hyphens, unless the page has made them up', () => {
    expect(['marginTop', 'color', '--gapSize'].map(kebab)).toEqual([
      'margin-top',
      'color',
      '--gapSize',
    ]);
  });

  it('are written as CSS, with pixels where a length is meant', () => {
    expect(
      styleRule('.a', {
        marginTop: 8,
        zIndex: 3,
        opacity: 0.5,
        '--gapSize': 4,
        top: 0,
        gap: '1em',
      }),
    ).toBe(
      '.a {\n  margin-top: 8px;\n  z-index: 3;\n  opacity: 0.5;\n  --gapSize: 4;\n  top: 0;\n  gap: 1em;\n}',
    );
    expect(() => styleRule('.a', {})).toThrow('no styles');
  });
});
