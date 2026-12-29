/**
 * Which rule decides about a property. Chrome lists the rules that match an element, but not which
 * declaration wins, so that is worked out here from their order.
 */

/** A declaration as the protocol reports it. Without `range` it is part of a shorthand. */
interface CssProperty {
  name: string;
  value: string;
  important?: boolean;
  disabled?: boolean;
  parsedOk?: boolean;
  range?: { startLine: number; startColumn?: number };
  longhandProperties?: { name: string; value: string }[];
}

interface CssStyle {
  cssProperties: CssProperty[];
  styleSheetId?: string;
  range?: { startLine: number };
}

interface CssRule {
  selectorList: { text: string };
  /** Selectors of the rules around a nested one, the innermost first. */
  nestingSelectors?: string[];
  origin: string;
  style: CssStyle;
  styleSheetId?: string;
  media?: { text: string }[];
  containerQueries?: { text: string }[];
  supports?: { text: string }[];
  layers?: { text: string }[];
  scopes?: { text: string }[];
}

/** Answer of `CSS.getMatchedStylesForNode`, as far as it is used. */
export interface MatchedStyles {
  inlineStyle?: CssStyle;
  attributesStyle?: CssStyle;
  matchedCSSRules?: { rule: CssRule }[];
  inherited?: { inlineStyle?: CssStyle; matchedCSSRules: { rule: CssRule }[] }[];
  pseudoElements?: { pseudoType: string; matches: { rule: CssRule }[] }[];
}

/**
 * Longhands by shorthand. The protocol does not say what a shorthand with `var()` in its value sets,
 * because that is known only when the value is computed.
 */
export type Shorthands = ReadonlyMap<string, string[]>;

/** Values that are not known before they are computed. */
const COMPUTED_LATER = /\b(?:var|env|attr|if)\(/;

/** One place that sets a property. */
export interface Declaration {
  /** Selector, or `style attribute` and the like. */
  selector: string;
  /** Name as written, for example `margin` for `margin-top`. */
  name: string;
  /** Value as written, with `!important`. */
  value: string;
  important: boolean;
  /** `@media` and other conditions around the rule. */
  conditions: string[];
  layer: string;
  origin: string;
  sheet?: string;
  line?: number;
  column?: number;
  /** Number of longhands it sets. */
  covers: number;
}

/**
 * List the longhands that a style sets.
 * @param style Declarations of a rule or of the element itself.
 * @param rest The rule they belong to.
 * @param shorthands What shorthands set where the protocol does not say it.
 * @returns The last valid declaration for each longhand.
 */
function declarations(
  style: CssStyle | undefined,
  rest: Pick<Declaration, 'selector' | 'conditions' | 'layer' | 'origin'>,
  shorthands: Shorthands,
): Map<string, Declaration> {
  const result = new Map<string, Declaration>();
  for (const property of style?.cssProperties ?? []) {
    const { name, value, important = false, range } = property;
    // Entries without a place in the source repeat what the shorthand before them says.
    if (property.disabled || property.parsedOk === false || (!range && style?.range)) continue;
    const text = important && !/!important/i.test(value) ? `${value} !important` : value;
    const parts = property.longhandProperties?.map((longhand) => longhand.name) ?? [];
    const longhands = parts.length ? parts : (shorthands.get(name) ?? [name]);
    const place = {
      sheet: style?.styleSheetId,
      line: range?.startLine,
      column: range?.startColumn,
    };
    const entry = { ...rest, ...place, name, value: text, important, covers: longhands.length };
    for (const longhand of longhands) {
      // Within one rule the last one counts, unless an earlier one is important.
      if (result.get(longhand)?.important && !important) continue;
      result.set(longhand, entry);
    }
  }
  return result;
}

/** Selector of a rule, with those of the rules around it in the place of `&`. */
function selectorOf({ selectorList, nestingSelectors = [] }: CssRule): string {
  return nestingSelectors.reduce(
    (inner, outer) =>
      inner
        .split(/\s*,\s*(?![^(]*\))/)
        .map((one) => (one.includes('&') ? one.replaceAll('&', outer) : `${outer} ${one}`))
        .join(', '),
    selectorList.text,
  );
}

/** Describe a rule for its declarations. */
function ruleParts({ rule }: { rule: CssRule }) {
  const { origin, media = [], containerQueries = [], supports = [], layers, scopes = [] } = rule;
  return {
    selector: selectorOf(rule),
    origin,
    // The protocol starts with the innermost one.
    layer: (layers ?? [])
      .map(({ text }) => text)
      .reverse()
      .join('.'),
    conditions: [
      ...media.filter(({ text }) => text).map(({ text }) => `@media ${text}`),
      ...containerQueries.map(({ text }) => `@container ${text}`),
      ...supports.map(({ text }) => `@supports ${text}`),
      ...scopes.map(({ text }) => `@scope ${text}`),
    ],
  };
}

/**
 * Collect the declarations of an element, from the weakest to the strongest.
 * @param styles Its rules in the order of the protocol, and its own styles.
 * @param shorthands What shorthands set where the protocol does not say it.
 */
function ranked(
  styles: Pick<MatchedStyles, 'inlineStyle' | 'attributesStyle' | 'matchedCSSRules'>,
  shorthands: Shorthands,
): Map<string, Declaration[]> {
  const own = (selector: string) => ({ selector, origin: 'regular', layer: '', conditions: [] });
  const rules = (styles.matchedCSSRules ?? []).map((match) =>
    declarations(match.rule.style, ruleParts(match), shorthands),
  );
  // Attributes such as `width` are weaker than all rules of the page.
  const firstOwn = (styles.matchedCSSRules ?? []).findIndex(
    ({ rule }) => rule.origin !== 'user-agent' && rule.origin !== 'user',
  );
  const split = firstOwn < 0 ? rules.length : firstOwn;
  const sources = [
    ...rules.slice(0, split),
    declarations(styles.attributesStyle, own('attribute'), shorthands),
    ...rules.slice(split),
    declarations(styles.inlineStyle, own('style attribute'), shorthands),
  ];
  const layers = [
    ...new Set(sources.flatMap((source) => [...source.values()].map((d) => d.layer))),
  ].filter(Boolean);
  const byName = new Map<string, Declaration[]>();
  for (const source of sources)
    for (const [longhand, declaration] of source)
      byName.set(longhand, [...(byName.get(longhand) ?? []), declaration]);
  /** Among important declarations the order of origins and of layers is the other way round. */
  const strength = (d: Declaration): number[] => {
    if (!d.important) return [0, 0];
    if (d.origin === 'user-agent') return [3, 0];
    if (d.origin === 'user') return [2, 0];
    if (d.selector === 'style attribute') return [1, Number.MAX_SAFE_INTEGER];
    // Those without a layer are the weakest here.
    return [1, d.layer ? layers.length - layers.indexOf(d.layer) : 0];
  };
  for (const [longhand, list] of byName) {
    const order = list.map((declaration, i) => ({
      declaration,
      key: [...strength(declaration), i],
    }));
    order.sort((a, b) => {
      const at = a.key.findIndex((value, i) => value !== b.key[i]);
      return at < 0 ? 0 : a.key[at] - b.key[at];
    });
    byName.set(
      longhand,
      order.map(({ declaration }) => declaration),
    );
  }
  return byName;
}

/** All styles in an answer of the protocol, those of the elements around included. */
const stylesOf = ({
  inlineStyle,
  attributesStyle,
  matchedCSSRules,
  inherited = [],
}: MatchedStyles) =>
  [
    inlineStyle,
    attributesStyle,
    ...(matchedCSSRules ?? []).map(({ rule }) => rule.style),
    ...inherited.flatMap((above) => [
      above.inlineStyle,
      ...above.matchedCSSRules.map(({ rule }) => rule.style),
    ]),
  ].filter((style) => style !== undefined);

/**
 * Find the declarations that the protocol does not take apart, for `decide`.
 * @param styles Answer of the protocol.
 * @returns Names of properties that may be shorthands.
 */
export function openShorthands(styles: MatchedStyles): string[] {
  const names = stylesOf(styles)
    .flatMap(({ cssProperties }) => cssProperties)
    .filter(
      ({ name, value, range, longhandProperties }) =>
        range &&
        !longhandProperties?.length &&
        !name.startsWith('--') &&
        COMPUTED_LATER.test(value),
    )
    .map(({ name }) => name);
  return [...new Set(names)];
}

/**
 * The styles of a part of an element, such as `::before`, which inherits from the element.
 * @param styles Answer of the protocol for the element.
 * @param type Name of the part without colons.
 */
export function stylesOfPart(styles: MatchedStyles, type: string): MatchedStyles {
  const { inlineStyle, matchedCSSRules = [], inherited = [], pseudoElements = [] } = styles;
  return {
    matchedCSSRules: pseudoElements.find(({ pseudoType }) => pseudoType === type)?.matches ?? [],
    inherited: [{ inlineStyle, matchedCSSRules }, ...inherited],
  };
}

/** Names and values that are there for other browsers, or for very old ones, on purpose. */
const FOR_OTHERS = /^[-*_]|^(?:zoom|filter|behavior)$/;
const VALUE_FOR_OTHERS = /^-|:?-(?:webkit|moz|ms|o)-|progid|expression\(|\\\d/;

/**
 * Find declarations that the browser does not understand, which are mistakes most of the time.
 * @param styles Answer of the protocol.
 * @returns The declarations of the page's own rules. Those for other browsers are left out, and so
 *   are those with another one for the same property next to them.
 */
export function mistakes(styles: MatchedStyles): Declaration[] {
  const rules = (styles.matchedCSSRules ?? []).filter(({ rule }) => rule.origin === 'regular');
  return rules.flatMap(({ rule }) => {
    const { cssProperties, styleSheetId: sheet } = rule.style;
    const isValid = (name: string) =>
      cssProperties.some((property) => property.name === name && property.parsedOk !== false);
    return cssProperties
      .filter(({ name, value, parsedOk, disabled, range }) => {
        const isForOthers = FOR_OTHERS.test(name) || VALUE_FOR_OTHERS.test(value);
        return parsedOk === false && !disabled && range && !isForOthers && !isValid(name);
      })
      .map(({ name, value, range }) => {
        const place = { sheet, line: range!.startLine, column: range!.startColumn };
        return { ...ruleParts({ rule }), ...place, name, value, important: false, covers: 1 };
      });
  });
}

/** What decides about a property. */
export interface Decision {
  /** The declaration that wins; undefined when nothing but the browser's default applies. */
  winner?: Declaration;
  /** Declarations that lose, the strongest first. Those of the browser are left out. */
  losers: Declaration[];
  /** How many elements up the winner is, for inherited values. */
  inheritedFrom?: number;
}

/** Properties that pass from an element to those in it. */
const INHERITED =
  /^(?:-webkit-(?:text|font|line-clamp)|border-(?:collapse|spacing)|caption-side|color$|color-scheme|cursor|direction|empty-cells|font|hyphens|letter-spacing|line-(?:break|height)|list-style|orphans|overflow-wrap|pointer-events|quotes|tab-size|text-(?:align|indent|rendering|shadow|transform|wrap|underline-offset)|user-select|visibility|white-space|widows|word|writing-mode|--)/;

/**
 * Find out which declaration decides about each property.
 * @param styles Answer of the protocol.
 * @param wanted Longhands to explain; without it, all that the page itself sets on the element.
 * @param shorthands What shorthands set where the protocol does not say it, see `openShorthands`.
 * @returns Decisions by longhand.
 */
export function decide(
  styles: MatchedStyles,
  wanted?: string[],
  shorthands: Shorthands = new Map(),
): Map<string, Decision> {
  const own = ranked(styles, shorthands);
  const isAuthor = ({ origin }: Declaration) => origin !== 'user-agent';
  const names =
    wanted ?? [...own].filter(([, list]) => list.some(isAuthor)).map(([longhand]) => longhand);
  const result = new Map<string, Decision>();
  for (const name of names) {
    const list = own.get(name) ?? [];
    if (list.length) {
      result.set(name, {
        winner: list.at(-1),
        losers: list.slice(0, -1).reverse().filter(isAuthor),
      });
      continue;
    }
    const above = INHERITED.test(name) ? (styles.inherited ?? []) : [];
    const found = above
      .map((ancestor, i) => ({ list: ranked(ancestor, shorthands).get(name) ?? [], up: i + 1 }))
      .find((entry) => entry.list.length);
    result.set(
      name,
      found ? { winner: found.list.at(-1), losers: [], inheritedFrom: found.up } : { losers: [] },
    );
  }
  return result;
}
