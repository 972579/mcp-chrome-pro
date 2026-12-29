/** Finds text that is only in stylesheets, such as `.required::after { content: "required" }`. */

/** What was found in a sheet, and how many rules it had then: scripts add rules to some. */
const known = new WeakMap<CSSStyleSheet, { rules: number; found: boolean }>();

/** Whether a value of `content` can contain words. Icons are characters without a meaning. */
const hasWords = (content: string) => /"[^"]*[\p{L}\p{N}]|\b(?:attr|var)\(/u.test(content);

/**
 * Whether some rules can add words to elements.
 * @param rules Rules of a sheet, or those inside of `@media` and the like.
 */
function addWords(rules: CSSRuleList): boolean {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule && hasWords(rule.style.content)) return true;
    if (rule instanceof CSSImportRule && rule.styleSheet && sheetAddsWords(rule.styleSheet))
      return true;
    if ('cssRules' in rule && addWords(rule.cssRules as CSSRuleList)) return true;
  }
  return false;
}

/** Whether a sheet can add words to elements. Yes for those of other sites, which are secret. */
function sheetAddsWords(sheet: CSSStyleSheet): boolean {
  let rules: CSSRuleList;
  try {
    rules = sheet.cssRules;
  } catch {
    return true;
  }
  const before = known.get(sheet);
  if (before?.rules === rules.length) return before.found;
  const found = addWords(rules);
  known.set(sheet, { rules: rules.length, found });
  return found;
}

/**
 * Whether elements may have text that a stylesheet adds. Looking at each element for that takes
 * longer than all the rest of a search, and few pages have such text.
 * @param root Document or shadow root that the elements are in.
 */
export function mayGenerateText(root: Node): boolean {
  if (!(root instanceof Document || root instanceof ShadowRoot)) return true;
  return [...root.styleSheets, ...root.adoptedStyleSheets].some(sheetAddsWords);
}

/** Whether a stylesheet adds words to an element. */
export const hasGeneratedText = (element: Element): boolean =>
  ['::before', '::after'].some((part) => hasWords(getComputedStyle(element, part).content));
