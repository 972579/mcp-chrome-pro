/** Finds text that is only in stylesheets, such as `.required::after { content: "required" }`. */
import { inAnyState, selectorOfRule } from './selectors';

/** Whether a value of `content` can contain words. Icons are characters without a meaning. */
const hasWords = (content: string) => /"[^"]*[\p{L}\p{N}]|\b(?:attr|var)\(/u.test(content);

/** What stylesheets put before and after the content of an element. */
export type Generated = (element: Element) => { before: string; after: string } | undefined;

/**
 * Collect the selectors of rules that can add words to elements.
 * @param sheet Stylesheet. Reading all rules of a large page takes about a millisecond, so nothing
 *   is kept: scripts change rules without anybody noticing.
 * @param selectors Gets the selectors.
 * @returns False when the sheet is of another site and cannot be read.
 */
function collect(sheet: CSSStyleSheet, selectors: string[]): boolean {
  let isReadable = true;
  const visit = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule && hasWords(rule.style.content))
        selectors.push(inAnyState(selectorOfRule(rule)));
      if (rule instanceof CSSImportRule && rule.styleSheet)
        isReadable = collect(rule.styleSheet, selectors) && isReadable;
      if ('cssRules' in rule) visit(rule.cssRules as CSSRuleList);
    }
  };
  try {
    visit(sheet.cssRules);
  } catch {
    return false;
  }
  return isReadable;
}

/** The text in a value of `content`, which can consist of several strings. */
const textIn = (content: string) =>
  [...content.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((match) => match[1]).join('');

/**
 * Look for elements with text that a stylesheet adds. Asking each element for it takes longer than
 * all the rest of a search, so only those are asked that a rule with such text may be for.
 * @param root Document or shadow root that the elements are in.
 * @returns Reads the text of an element; undefined when no element has any.
 */
export function generatedText(root: Node): Generated | undefined {
  const selectors: string[] = [];
  const isKnown =
    (root instanceof Document || root instanceof ShadowRoot) &&
    [...root.styleSheets, ...root.adoptedStyleSheets]
      .map((sheet) => collect(sheet, selectors))
      .every(Boolean);
  if (isKnown && !selectors.length) return undefined;
  const elements = isKnown ? new Set(root.querySelectorAll(selectors.join())) : undefined;
  if (elements && !elements.size) return undefined;
  return (element) => {
    if (elements && !elements.has(element)) return undefined;
    const [before, after] = ['::before', '::after'].map((part) =>
      textIn(getComputedStyle(element, part).content),
    );
    return before || after ? { before, after } : undefined;
  };
}
