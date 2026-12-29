/**
 * Style rules as text that can be put together. Styles are tried out in many small steps, and what
 * comes of them has to read like something a person would write into a stylesheet. The browser's own
 * objects do not serve for that: they write `#e60012` as `rgb(230, 0, 18)` and split shorthands.
 */

/** A declaration as it was written. */
export interface Declaration {
  name: string;
  /** Without `!important`. */
  value: string;
  important: boolean;
}

/** The declarations of one rule. */
export interface Leaf {
  /** Selectors and conditions around them, from the outside. At least one is a selector. */
  path: string[];
  declarations: Declaration[];
  /** A statement or a rule of another kind, such as `@keyframes`, as it was written. */
  raw?: string;
}

/** Rules that contain style rules. All others that start with `@` are taken as a whole. */
const GROUPS = /^@(?:media|supports|container|layer|scope|starting-style|document)\b/i;

/**
 * Find where something ends, without being misled by strings, comments and brackets.
 * @param css Text.
 * @param from Where to start.
 * @param stops Characters that end it outside of brackets.
 * @returns Position of the first of them, or the length of the text.
 */
function endOf(css: string, from: number, stops: string): number {
  let depth = 0;
  for (let i = from; i < css.length; i += 1) {
    const char = css[i];
    if (char === '\\') i += 1;
    else if (char === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) return css.length;
      i = end + 1;
    } else if (char === '"' || char === "'") {
      for (i += 1; i < css.length && css[i] !== char && css[i] !== '\n'; i += 1)
        if (css[i] === '\\') i += 1;
    } else if (!depth && stops.includes(char)) return i;
    else if (char === '(' || char === '[') depth += 1;
    else if ((char === ')' || char === ']') && depth) depth -= 1;
  }
  return css.length;
}

/** Take comments out of a text, but not what looks like one in a string. */
const withoutComments = (text: string) =>
  text.replace(
    /("(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*')|\/\*[^]*?\*\//g,
    (_, string) => string ?? ' ',
  );

/** Write a selector or a condition the same way however it was typed. */
const tidy = (text: string) => withoutComments(text).replace(/\s+/g, ' ').trim();

/**
 * Read a declaration.
 * @param text For example `color: red !important`.
 * @returns The declaration, or undefined when it is none.
 */
function declarationOf(text: string): Declaration | undefined {
  const [, name, written] =
    /^\s*(--[^\s:]+|[*_]?[\w-]+)\s*:([^]*)$/.exec(withoutComments(text)) ?? [];
  if (!name) return undefined;
  const value = written.trim().replace(/\s*!\s*important$/i, '');
  const important = value.length !== written.trim().length;
  return { name: name.startsWith('--') ? name : name.toLowerCase(), value, important };
}

/**
 * Take CSS apart.
 * @param css Style rules, also nested ones and those in `@media` and the like.
 * @returns The rules that have declarations of their own, in the order of the text. What is not
 *   understood is left out; whether something is valid is for the browser to say.
 */
export function parseRules(css: string): Leaf[] {
  const leaves: Leaf[] = [];
  let at = 0;
  /** Read up to the end of a block, or of the text. */
  const block = (path: string[]) => {
    let leaf: Leaf | undefined;
    const isStyle = path.length > 0 && !path.at(-1)!.startsWith('@');
    // Declarations right in a condition belong to the selector around it.
    const isInStyle = path.some((part) => !part.startsWith('@'));
    while (at < css.length) {
      const end = endOf(css, at, ';{}');
      const text = css.slice(at, end);
      const stop = css[end];
      at = end + 1;
      if (stop === '{' && /^\s*--/.test(withoutComments(text)) && text.includes(':')) {
        // The value of a custom property may contain a block.
        const from = end - text.length;
        for (let depth = 1; depth && at < css.length;) {
          at = endOf(css, at, '{}');
          depth += css[at] === '{' ? 1 : -1;
          at += 1;
        }
        at = endOf(css, at, ';}');
        const declaration = declarationOf(css.slice(from, at));
        if (declaration) (leaf ??= begin(path)).declarations.push(declaration);
        if (css[at] === ';') at += 1;
        continue;
      }
      if (stop === '{') {
        const prelude = tidy(text);
        if (prelude.startsWith('@') && !GROUPS.test(prelude)) {
          const from = end - text.length;
          for (let depth = 1; depth && at < css.length;) {
            at = endOf(css, at, '{}');
            depth += css[at] === '{' ? 1 : -1;
            at += 1;
          }
          leaves.push({
            path: [...path, prelude],
            declarations: [],
            raw: css.slice(from, at).trim(),
          });
        } else block([...path, prelude]);
        leaf = undefined;
        continue;
      }
      if (/^\s*@/.test(withoutComments(text)))
        leaves.push({ path: [...path, tidy(text)], declarations: [], raw: `${tidy(text)};` });
      else if (isStyle || isInStyle) {
        const declaration = declarationOf(text);
        if (declaration) (leaf ??= begin(path)).declarations.push(declaration);
      }
      if (stop === '}') return;
    }
  };
  const begin = (path: string[]): Leaf => {
    const leaf: Leaf = { path, declarations: [] };
    leaves.push(leaf);
    return leaf;
  };
  while (at < css.length) block([]);
  return leaves;
}

/** Whether two rules have the same selectors and conditions. */
const isSamePlace = (a: Leaf, b: Leaf) => a.path.join('\n') === b.path.join('\n');

/**
 * Add rules to others so that they have the same effect as if they came after them. What the new
 * ones make useless is taken away, and they go into an earlier rule with the same selector where
 * that changes nothing.
 * @param rules Rules so far; not changed.
 * @param added New rules.
 * @param longhandsOf Properties that a declaration sets; none when the browser does not understand it.
 */
export function mergeRules(
  rules: Leaf[],
  added: Leaf[],
  longhandsOf: (declaration: Declaration) => string[],
): Leaf[] {
  let result = rules.map((leaf) => ({ ...leaf, declarations: [...leaf.declarations] }));
  for (const leaf of added) {
    if (leaf.raw !== undefined) {
      // Several fonts can have the same first line; everything else counts once.
      const isKept = (other: Leaf) =>
        other.raw === undefined ||
        !isSamePlace(other, leaf) ||
        /^@font-face/i.test(leaf.path.at(-1)!);
      result = [...result.filter(isKept), { ...leaf }];
      continue;
    }
    /** What the new rule sets, and whether that is important. */
    const sets = new Map<string, boolean>();
    for (const declaration of leaf.declarations)
      for (const name of longhandsOf(declaration))
        sets.set(name, declaration.important || !!sets.get(name));
    const isUseless = (declaration: Declaration) => {
      const names = longhandsOf(declaration);
      return (
        names.length > 0 &&
        names.every((name) => sets.has(name) && (sets.get(name) || !declaration.important))
      );
    };
    for (const other of result)
      if (other.raw === undefined && isSamePlace(other, leaf))
        other.declarations = other.declarations.filter((declaration) => !isUseless(declaration));
    result = result.filter((other) => other.raw !== undefined || other.declarations.length);
    const at = result.findLastIndex((other) => other.raw === undefined && isSamePlace(other, leaf));
    // Moving up past a rule that sets the same could turn round which of them wins.
    const isInTheWay = (other: Leaf) =>
      other.declarations.some((declaration) =>
        longhandsOf(declaration).some((name) => sets.has(name)),
      );
    if (at >= 0 && !result.slice(at + 1).some(isInTheWay))
      result[at].declarations.push(...leaf.declarations);
    else result.push({ ...leaf, declarations: [...leaf.declarations] });
  }
  return result;
}

/** Write a declaration. */
export const declarationText = ({ name, value, important }: Declaration) =>
  `${name}: ${value}${important ? ' !important' : ''};`;

/**
 * Write rules as a stylesheet.
 * @param rules Rules from `parseRules` or `mergeRules`.
 * @param commentOf What to say about a declaration, if anything.
 */
export function rulesText(
  rules: Leaf[],
  commentOf: (leaf: Leaf, declaration: Declaration) => string | undefined = () => undefined,
): string {
  return rules
    .map((leaf) => {
      const around = leaf.raw === undefined ? leaf.path : leaf.path.slice(0, -1);
      const indent = (depth: number) => '  '.repeat(depth);
      const inside =
        leaf.raw === undefined
          ? leaf.declarations.map((declaration) => {
              const comment = commentOf(leaf, declaration)?.replaceAll('*/', '*\u200b/');
              return `${indent(around.length)}${declarationText(declaration)}${comment ? ` /* ${comment} */` : ''}`;
            })
          : [`${indent(around.length)}${leaf.raw}`];
      return [
        ...around.map((part, i) => `${indent(i)}${part} {`),
        ...inside,
        ...around.map((_, i) => `${indent(around.length - 1 - i)}}`),
      ].join('\n');
    })
    .join('\n');
}

/**
 * Split a list at its commas, but not at those in brackets and strings.
 * @param list For example a list of selectors.
 */
export function splitList(list: string): string[] {
  const parts: string[] = [];
  for (let from = 0; from <= list.length;) {
    const end = endOf(list, from, ',');
    parts.push(list.slice(from, end).trim());
    from = end + 1;
  }
  return parts.filter(Boolean);
}

/**
 * Put the selector of a rule into that of the rule around it, whose place `&` takes.
 * @param outer Selector around.
 * @param inner Selector as written in the nested rule.
 */
export function nestSelector(outer: string, inner: string): string {
  const place = `:is(${outer})`;
  const nested = splitList(inner).map((part) => {
    let isPlaced = false;
    // An `&` in a string, such as the value of an attribute, or behind a backslash is a character.
    const selector = part.replace(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\\.|&/g, (piece) => {
      if (piece !== '&') return piece;
      isPlaced = true;
      return place;
    });
    return isPlaced ? selector : `${place} ${selector}`;
  });
  return nested.join(', ');
}

/**
 * The selector of a rule as it would be outside of others.
 * @param path Selectors and conditions around its declarations.
 */
export const selectorOf = (path: string[]): string =>
  path
    .filter((part) => !part.startsWith('@'))
    .reduce((outer, inner) => (outer ? nestSelector(outer, inner) : inner), '');
