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
  range?: { startLine: number };
  longhandProperties?: { name: string; value: string }[];
}

interface CssStyle {
  cssProperties: CssProperty[];
  styleSheetId?: string;
  range?: { startLine: number };
}

interface CssRule {
  selectorList: { text: string };
  origin: string;
  style: CssStyle;
  styleSheetId?: string;
  media?: { text: string }[];
  containerQueries?: { text: string }[];
  supports?: { text: string }[];
  layers?: { text: string }[];
}

/** Answer of `CSS.getMatchedStylesForNode`, as far as it is used. */
export interface MatchedStyles {
  inlineStyle?: CssStyle;
  attributesStyle?: CssStyle;
  matchedCSSRules?: { rule: CssRule }[];
  inherited?: { inlineStyle?: CssStyle; matchedCSSRules: { rule: CssRule }[] }[];
}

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
  /** Number of longhands it sets. */
  covers: number;
}

/**
 * List the longhands that a style sets.
 * @param style Declarations of a rule or of the element itself.
 * @param rest The rule they belong to.
 * @returns The last valid declaration for each longhand.
 */
function declarations(
  style: CssStyle | undefined,
  rest: Pick<Declaration, 'selector' | 'conditions' | 'layer' | 'origin'>,
): Map<string, Declaration> {
  const result = new Map<string, Declaration>();
  for (const property of style?.cssProperties ?? []) {
    const { name, value, important = false, range } = property;
    // Entries without a place in the source repeat what the shorthand before them says.
    if (property.disabled || property.parsedOk === false || (!range && style?.range)) continue;
    const text = important && !/!important/i.test(value) ? `${value} !important` : value;
    const parts = property.longhandProperties?.map((longhand) => longhand.name) ?? [];
    const longhands = parts.length ? parts : [name];
    const place = { sheet: style?.styleSheetId, line: range?.startLine };
    const entry = { ...rest, ...place, name, value: text, important, covers: longhands.length };
    for (const longhand of longhands) {
      // Within one rule the last one counts, unless an earlier one is important.
      if (result.get(longhand)?.important && !important) continue;
      result.set(longhand, entry);
    }
  }
  return result;
}

/** Describe a rule for its declarations. */
function ruleParts({ rule }: { rule: CssRule }) {
  const { selectorList, origin, media = [], containerQueries = [], supports = [], layers } = rule;
  return {
    selector: selectorList.text,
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
    ],
  };
}

/**
 * Collect the declarations of an element, from the weakest to the strongest.
 * @param styles Its rules in the order of the protocol, and its own styles.
 */
function ranked(
  styles: Pick<MatchedStyles, 'inlineStyle' | 'attributesStyle' | 'matchedCSSRules'>,
): Map<string, Declaration[]> {
  const own = (selector: string) => ({ selector, origin: 'regular', layer: '', conditions: [] });
  const rules = (styles.matchedCSSRules ?? []).map((match) =>
    declarations(match.rule.style, ruleParts(match)),
  );
  // Attributes such as `width` are weaker than all rules of the page.
  const firstOwn = (styles.matchedCSSRules ?? []).findIndex(
    ({ rule }) => rule.origin !== 'user-agent' && rule.origin !== 'user',
  );
  const split = firstOwn < 0 ? rules.length : firstOwn;
  const sources = [
    ...rules.slice(0, split),
    declarations(styles.attributesStyle, own('attribute')),
    ...rules.slice(split),
    declarations(styles.inlineStyle, own('style attribute')),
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
 * @returns Decisions by longhand.
 */
export function decide(styles: MatchedStyles, wanted?: string[]): Map<string, Decision> {
  const own = ranked(styles);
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
      .map((ancestor, i) => ({ list: ranked(ancestor).get(name) ?? [], up: i + 1 }))
      .find((entry) => entry.list.length);
    result.set(
      name,
      found ? { winner: found.list.at(-1), losers: [], inheritedFrom: found.up } : { losers: [] },
    );
  }
  return result;
}
